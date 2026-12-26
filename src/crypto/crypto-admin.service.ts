import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../common/services/prisma.service';
import { PaymentOrchestratorService } from '../payment-orchestrator/payment-orchestrator.service';
import { RAILS } from '../common/connectors/rail';
import { CryptoAdapter } from '../adapters/crypto/crypto.adapter';
import {
  CRYPTO_PROVIDER_CODE,
  DEFAULT_EXPIRY_MINUTES,
  DEFAULT_LATE_GRACE_HOURS,
} from '../adapters/crypto/crypto-config';
import { LedgerError } from '../adapters/crypto/crypto-ledger';
import { CryptoWatcherScheduler } from '../workers/crypto-watcher.scheduler';
import { RelayerKeys } from '../adapters/crypto/x402/relayer-key';
import { listInvoices, listTransfers } from './crypto-admin-lists';
import { CryptoSettingsUpdate, mergedCryptoConfig } from './crypto-settings-update';
import { CryptoSettingsView } from './crypto-settings-view';

export type { CryptoSettingsUpdate } from './crypto-settings-update';

function mapLedgerError(error: unknown): never {
  if (error instanceof LedgerError) {
    if (error.kind === 'not_found') throw new NotFoundException(error.message);
    if (error.kind === 'conflict') throw new ConflictException(error.message);
    throw new BadRequestException(error.message);
  }
  throw error;
}

/**
 * The admin side of the crypto rail: where the wallets and API keys are set,
 * what every invoice is doing, and what to do with money that arrived without
 * a recognisable invoice.
 *
 * The operator's actions on a transfer and the write of the settings are
 * here. The rest is handed on:
 *
 * - `crypto-settings-view`    what the settings page shows, secrets masked
 * - `crypto-settings-update`  an update merged over the stored settings and checked
 * - `crypto-admin-lists`      the lists of invoices and transfers
 */
@Injectable()
export class CryptoAdminService {
  private readonly keys: RelayerKeys;
  private readonly view: CryptoSettingsView;

  constructor(
    private readonly prisma: PrismaService,
    private readonly orchestrator: PaymentOrchestratorService,
    private readonly watcher: CryptoWatcherScheduler,
  ) {
    this.keys = new RelayerKeys(prisma);
    this.view = new CryptoSettingsView(prisma, this.keys, watcher, {
      provider: () => this.provider(),
      adapter: () => this.adapter(),
    });
  }

  private adapter(): CryptoAdapter {
    return this.orchestrator.getAdapter(RAILS.CRYPTO) as CryptoAdapter;
  }

  private provider() {
    return this.prisma.paymentProvider.findUnique({ where: { code: CRYPTO_PROVIDER_CODE } });
  }

  /**
   * Everything the settings page shows. Wallet addresses are public and shown
   * in full; API keys and the webhook secret only as their last characters.
   */
  async getSettings() {
    return this.view.getSettings();
  }

  /**
   * Make billing a new Turnkey API key, retiring the old one. Only the public
   * half is returned — to be added to the API user in Turnkey.
   */
  async rotateX402Key() {
    return this.keys.rotate();
  }

  /** Fetch rates now instead of waiting for the hourly refresh. */
  async refreshRates() {
    try {
      return await this.adapter().fx.refresh({ force: true });
    } catch (error: any) {
      throw new BadRequestException(error.message);
    }
  }

  /**
   * Change the settings. Merged over what is stored — a field left out keeps
   * its value, `null` removes it — and every wallet is checked as an address
   * on its own chain first, because a typo there sends customers' money to an
   * address nobody holds the key to.
   */
  async updateSettings(update: CryptoSettingsUpdate) {
    const provider = await this.provider();
    const config = mergedCryptoConfig(provider, update);
    if (provider) {
      await this.prisma.paymentProvider.update({
        where: { id: provider.id },
        data: { config, ...(update.isActive !== undefined ? { isActive: update.isActive } : {}) },
      });
    } else {
      await this.prisma.paymentProvider.create({
        data: {
          code: CRYPTO_PROVIDER_CODE,
          name: 'Crypto (stablecoins)',
          isActive: update.isActive ?? false,
          supportedModes: ['PAYMENT'],
          currencies: ['USD'],
          countries: ['GLOBAL'],
          config: {
            expiryMinutes: DEFAULT_EXPIRY_MINUTES,
            lateGraceHours: DEFAULT_LATE_GRACE_HOURS,
            ...config,
          },
        },
      });
    }
    return this.getSettings();
  }

  /** Invoices, newest first, with the order each one is for. */
  async listInvoices(filter: { status?: string; limit?: number }) {
    return listInvoices(this.prisma, filter);
  }

  /** Transfers, newest first — by default the ones waiting for an admin. */
  async listTransfers(filter: { status?: string; limit?: number }) {
    return listTransfers(this.prisma, filter);
  }

  /**
   * Attribute an unmatched transfer to an invoice and settle its order.
   *
   * Refused when the order can no longer be paid — it has expired, or was
   * paid some other way — because then there is nothing to settle and the
   * money is owed back to the customer instead; that is an explicit decision,
   * not something to do by attaching it here.
   */
  async assign(transferId: string, invoiceRowId: string, adminId: string, note?: string) {
    const invoice = await this.prisma.cryptoInvoice.findUnique({ where: { id: invoiceRowId } });
    if (!invoice) throw new NotFoundException(`Invoice not found: ${invoiceRowId}`);
    const intent = await this.prisma.paymentIntent.findFirst({
      where: { providerIntentId: invoice.invoiceId, rail: RAILS.CRYPTO },
    });
    if (!intent) throw new NotFoundException('That invoice has no payment to settle');
    if (!['created', 'opened'].includes(intent.status)) {
      throw new ConflictException(
        `That order's payment is already ${intent.status}. Refund the customer, or open a new order for them and assign the transfer to its invoice.`,
      );
    }
    const live = await this.prisma.paymentIntent.findFirst({
      where: {
        orderId: intent.orderId,
        status: { in: ['created', 'opened'] },
        NOT: { id: intent.id },
      },
    });
    if (live) {
      throw new ConflictException(
        'This order has a newer invoice; assign the transfer to that one',
      );
    }

    const assigned = await this.adapter()
      .ledger.assign(transferId, invoiceRowId, adminId, note)
      .catch(mapLedgerError);
    const adapter = this.adapter();
    await adapter.attach(assigned.invoice, {
      chain: assigned.transfer.chain,
      txHash: assigned.transfer.txHash,
      from: assigned.transfer.fromAddress,
      to: assigned.transfer.toAddress,
      token: assigned.transfer.token,
      amount: assigned.transfer.amountRaw,
      confirmations: assigned.transfer.confirmations,
      isFinal: assigned.transfer.isFinal,
      manual: true,
      resolvedBy: adminId,
    });

    const status = await adapter.getIntentStatus(assigned.invoice.invoiceId);
    if (status.status !== intent.status && ['opened', 'paid'].includes(status.status)) {
      await this.orchestrator.applyStateTransition(intent.id, status.status, status.providerData);
    }
    return { transferId, invoiceId: assigned.invoice.invoiceId, paymentStatus: status.status };
  }

  async ignore(transferId: string, adminId: string, note: string) {
    if (!note?.trim()) throw new BadRequestException('Say why the transfer is being set aside');
    const transfer = await this.adapter()
      .ledger.ignore(transferId, adminId, note.trim())
      .catch(mapLedgerError);
    return { transferId: transfer.id, status: transfer.status };
  }

  /** Run the watcher now instead of waiting for the next tick. */
  pollNow() {
    return this.watcher.poll();
  }
}
