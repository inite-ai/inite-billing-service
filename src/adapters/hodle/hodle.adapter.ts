import { createHmac } from 'crypto';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  Connector,
  ConnectorCapabilities,
  RegisterConnector,
  WebhookVerifyInput,
} from '../../common/connectors/connector.interface';
import { safeTimingSafeEqual } from '../../common/connectors/webhook-verify.util';
import {
  Quote,
  QuoteInput,
  QuoteProvider,
  record,
  refuse,
} from '../../common/connectors/rail-contract';
import { roundToMinorUnits } from '../../common/money';
import { RAILS } from '../../common/connectors/rail';
import {
  CreateIntentInput,
  opensProviderSubscription,
  CreateIntentResult,
  IntentStatusResult,
  PaymentMethod,
  WebhookParseResult,
} from '../../common/interfaces/payment-rail-adapter.interface';
import { PrismaService } from '../../common/services/prisma.service';
import { HODLE_CURRENCIES, HODLE_WALLET_TOPUP_PREFIX, HodleApi } from './hodle-api';
import { HodleWebhooks } from './hodle-webhooks';

export { HODLE_CURRENCIES, HODLE_WALLET_TOPUP_PREFIX } from './hodle-api';
export { HODLE_UNMATCHED_EVENT } from './hodle-webhooks';

/** Hodle's own guidance: refuse deliveries signed more than five minutes away from now. */
const WEBHOOK_TOLERANCE_SECONDS = 300;

/**
 * Deposit status → our intent status. The money is ours once the PIX settles
 * (`FIAT_PAID`); converting it into the asset is Hodle's step after that.
 */
const STATUS: Record<string, IntentStatusResult['status']> = {
  PENDING: 'opened',
  FIAT_PAID: 'paid',
  PROCESSING: 'paid',
  COMPLETED: 'paid',
  EXPIRED: 'expired',
  REFUNDED: 'refunded',
};

/**
 * Hodle (hodle.com.br) — PIX in reais. API reference: https://docs.hodle.com.br,
 * spec at https://hodle.com.br/openapi.json.
 *
 * A sale is a deposit (`POST /api/deposit/asset`): Hodle returns a PIX QR code
 * for the exact amount, the customer pays it from any bank app, and the reais
 * land on our Hodle account as the configured asset — BRS, Hodle's digital
 * real, unless the provider settings say otherwise. There is no page to
 * redirect to: the checkout shows the QR code and its copy-and-paste string
 * ({@link describeIntent}) and waits.
 *
 * Settlement arrives as a `DEPOSIT_PIX_CONFIRMED` webhook, signed with the
 * webhook's own secret; open deposits are also polled, since the sandbox sends
 * no webhooks at all.
 *
 * The adapter is the rail as the rest of the service calls it; two parts are
 * built here and share its logger: `hodle-api` (the provider row and the HTTP
 * client) and `hodle-webhooks` (webhook parsing and Pix contestations).
 */
@RegisterConnector(RAILS.HODLE)
@Injectable()
export class HodleAdapter implements Connector {
  private readonly logger = new Logger(HodleAdapter.name);

  private readonly api: HodleApi;
  private readonly webhooks: HodleWebhooks;

  constructor(private readonly prisma: PrismaService) {
    this.api = new HodleApi(prisma);
    this.webhooks = new HodleWebhooks(prisma, this.logger);
  }

  rail(): string {
    return RAILS.HODLE;
  }

  capabilities(): ConnectorCapabilities {
    return {
      supportedModes: ['PAYMENT'],
      requiresRedirect: false,
      statusPolling: true,
      currencies: HODLE_CURRENCIES,
      countries: ['BR'],
      // createPaymentIntent refuses under this, as Hodle does.
      minAmounts: { BRL: '1.00' },
      collects: ['buyer_approved'],
    };
  }

  /** One PIX code per period: the buyer approves each one. */
  quote(order: QuoteInput, provider: QuoteProvider): Quote {
    if (!HODLE_CURRENCIES.includes(order.currency.toUpperCase())) return refuse('currency');
    if (roundToMinorUnits(order.amount, 'BRL') < 100) return refuse('below_minimum');
    if (!record(provider.config).apiKey) return refuse('not_configured');
    return { ok: true, purpose: 'one_off', strategy: 'buyer_approved', chargedIn: 'BRL' };
  }

  async listMethods(): Promise<PaymentMethod[]> {
    return [{ id: 'PIX', type: 'pix', name: 'PIX', metadata: { method: 'PIX' } }];
  }

  /**
   * `X-Hodle-Signature` is hex(HMAC-SHA256(secret, "<X-Hodle-Timestamp>.<raw body>")),
   * the timestamp in Unix seconds. Fails closed without a secret, and refuses
   * a delivery signed outside the five-minute window, so a captured one cannot
   * be replayed later.
   *
   * A Hodle webhook listens to one event and has a secret of its own, so the
   * paid, refunded and dispute webhooks sign with different secrets: the
   * delivery is accepted if it matches any configured one (`webhookSecret`,
   * plus `webhookSecrets` — a list, or a string separated by commas or spaces).
   */
  verifyWebhook({ rawBody, headers, config, payload }: WebhookVerifyInput): boolean {
    // Hodle saves a webhook only after its signed WEBHOOK_TEST gets a 2xx, and
    // shows the secret only once the webhook exists. The test settles nothing
    // (handleWebhook records it and stops), so it is let through unsigned.
    if (payload?.event === 'WEBHOOK_TEST') return true;
    const secrets = webhookSecrets(config);
    const signature = headers['x-hodle-signature'];
    const timestamp = headers['x-hodle-timestamp'];
    if (!secrets.length || !signature || !timestamp || !/^\d+$/.test(timestamp)) return false;
    if (Math.abs(Date.now() / 1000 - Number(timestamp)) > WEBHOOK_TOLERANCE_SECONDS) return false;
    const given = signature.trim().toLowerCase();
    // Every secret is checked, so the time taken does not tell which one matched.
    let ok = false;
    for (const secret of secrets) {
      const expected = createHmac('sha256', secret)
        .update(`${timestamp}.`)
        .update(rawBody)
        .digest('hex');
      if (safeTimingSafeEqual(expected, given)) ok = true;
    }
    return ok;
  }

  async createPaymentIntent(input: CreateIntentInput): Promise<CreateIntentResult> {
    if (opensProviderSubscription(input)) {
      throw new BadRequestException('PIX through Hodle takes one-time payments only');
    }
    const currency = String(input.currency).toUpperCase();
    if (!HODLE_CURRENCIES.includes(currency)) {
      throw new BadRequestException(`PIX takes reais; this price is in ${input.currency}`);
    }
    const value = roundToMinorUnits(input.exactAmount ?? input.amount, currency);
    if (!Number.isFinite(value) || value < 100) {
      throw new BadRequestException('PIX through Hodle needs at least R$1.00');
    }

    const config = await this.api.getConfig();
    // Each attempt is its own deposit: an expired QR code is replaced, never revived.
    const externalId = `${input.orderId}-${Date.now().toString(36)}`;
    const body: Record<string, any> = {
      value,
      asset: config.asset,
      externalId,
      ...(config.network ? { network: config.network } : {}),
      ...(config.address ? { address: config.address } : {}),
    };

    let deposit: any;
    try {
      deposit = await this.api.call(config, '/api/deposit/asset', { method: 'POST', body });
    } catch (error: any) {
      if (error.status && error.status >= 400 && error.status < 500 && error.status !== 401) {
        throw new BadRequestException(
          `Hodle could not open this PIX: ${String(error.message).replace(/^Hodle \d+: /, '')}`,
        );
      }
      throw error;
    }
    if (!deposit?.qrCode) {
      throw new Error('Hodle created no PIX code for this deposit');
    }

    return {
      providerIntentId: deposit.externalId || externalId,
      providerCheckoutId: deposit.walletCharge ?? undefined,
      metadata: {
        hodle_external_id: deposit.externalId || externalId,
        hodle_wallet_charge: deposit.walletCharge ?? null,
        hodle_status: 'PENDING',
        qrCode: deposit.qrCode,
        value,
        fee: deposit.fee ?? null,
        asset: config.asset,
        order_id: input.orderId,
      },
    };
  }

  /**
   * A PIX that tops up a wallet: Hodle converts the reais into USDC and
   * delivers it on Base to `address` — the person's own wallet, not our
   * account. Billing never holds the money.
   */
  async depositToAddress(input: {
    value: number;
    address: string;
    externalId: string;
  }): Promise<{ qrCode: string; externalId: string; fee: number | null }> {
    if (!input.externalId.startsWith(HODLE_WALLET_TOPUP_PREFIX)) {
      throw new Error(`A wallet top-up's externalId starts with ${HODLE_WALLET_TOPUP_PREFIX}`);
    }
    if (!Number.isInteger(input.value) || input.value < 100) {
      throw new BadRequestException('PIX through Hodle needs at least R$1.00');
    }
    const config = await this.api.getConfig();
    let deposit: any;
    try {
      deposit = await this.api.call(config, '/api/deposit/asset', {
        method: 'POST',
        body: {
          value: input.value,
          asset: 'USDC',
          network: 'base',
          address: input.address,
          externalId: input.externalId,
        },
      });
    } catch (error: any) {
      if (error.status && error.status >= 400 && error.status < 500 && error.status !== 401) {
        throw new BadRequestException(
          `Hodle could not open this PIX: ${String(error.message).replace(/^Hodle \d+: /, '')}`,
        );
      }
      throw error;
    }
    if (!deposit?.qrCode) throw new Error('Hodle created no PIX code for this deposit');
    return {
      qrCode: deposit.qrCode,
      externalId: deposit.externalId || input.externalId,
      fee: typeof deposit.fee === 'number' ? deposit.fee : null,
    };
  }

  /** Hodle's status for a deposit, by our externalId (`PENDING`, `FIAT_PAID`, `COMPLETED`, …). */
  async depositStatus(externalId: string): Promise<string> {
    const config = await this.api.getConfig();
    const res = await this.api.call(config, `/api/deposit/asset/${encodeURIComponent(externalId)}`);
    return String(res?.data?.status ?? '').toUpperCase();
  }

  /**
   * Where a deposit stands, with the reais it settled. The QR code is for a
   * fixed amount, so a settled deposit's `value` is what the customer paid.
   * A delivery that failed after the PIX settled still counts as paid: the
   * money arrived, and Hodle refunds it with a refund event if it gives up.
   *
   * A Pix contestation (MED) the payer's bank won is reported as refunded: the
   * deposit itself does not change when the money goes back, so the accepted
   * dispute recorded on the intent by {@link handleWebhook} decides.
   */
  async getIntentStatus(providerIntentId: string): Promise<IntentStatusResult> {
    const intent = await this.prisma.paymentIntent.findFirst({
      where: { providerIntentId, rail: RAILS.HODLE },
    });
    const snapshot = (intent?.snapshot as Record<string, any>) || {};
    if (snapshot.hodleDispute?.status === 'ACCEPTED' && snapshot.hodleDispute.full !== false) {
      return {
        status: 'refunded',
        metadata: { hodle_dispute_id: snapshot.hodleDispute.disputeId ?? null },
        providerData: snapshot,
      };
    }

    const config = await this.api.getConfig();
    const res = await this.api.call(
      config,
      `/api/deposit/asset/${encodeURIComponent(providerIntentId)}`,
    );
    const data = res?.data ?? {};
    const raw = String(data.status ?? '').toUpperCase();
    let status: IntentStatusResult['status'] = STATUS[raw] ?? 'created';
    if (raw === 'FAILED') status = data.paidAt ? 'paid' : 'failed';

    const value = Number(data.value);
    return {
      status,
      ...(status === 'paid' && Number.isFinite(value)
        ? { amount: value / 100, currency: 'BRL' }
        : {}),
      metadata: {
        hodle_status: data.status ?? null,
        hodle_end_to_end_id: data.endToEndId ?? null,
        hodle_paid_at: data.paidAt ?? null,
      },
      providerData: { ...snapshot, hodleDeposit: data },
    };
  }

  /**
   * A PIX code that expired or failed cannot be paid any more: the customer
   * asking again gets a new one instead of the dead code back.
   */
  async replaceLiveIntent(intent: { providerIntentId: string | null }): Promise<boolean> {
    if (!intent.providerIntentId) return true;
    try {
      const { status } = await this.getIntentStatus(intent.providerIntentId);
      return status === 'expired' || status === 'failed';
    } catch (error: any) {
      this.logger.warn(
        `Could not check Hodle deposit ${intent.providerIntentId}: ${error.message}`,
      );
      return false;
    }
  }

  /** The PIX to pay: its QR code and copy-and-paste string, and how it stands. */
  async describeIntent(intent: {
    providerIntentId: string | null;
    status: string;
    snapshot: unknown;
  }): Promise<Record<string, any> | null> {
    if (!intent.providerIntentId) return null;
    const snapshot = (intent.snapshot as Record<string, any>) || {};
    const qrCode = snapshot.qrCode ?? snapshot.hodleDeposit?.qrCode;
    if (!qrCode) return null;
    const value = Number(snapshot.value ?? snapshot.hodleDeposit?.value);
    return {
      type: 'pix',
      qrCode,
      amount: Number.isFinite(value) ? (value / 100).toFixed(2) : null,
      currency: 'BRL',
      depositStatus: snapshot.hodleDeposit?.status ?? snapshot.hodle_status ?? 'PENDING',
    };
  }

  /** A Hodle webhook as the event and entity the processor works on (hodle-webhooks). */
  async handleWebhook(rawPayload: any): Promise<WebhookParseResult> {
    return this.webhooks.handleWebhook(rawPayload);
  }
}

/** Every webhook secret configured for Hodle: one per webhook, since each listens to one event. */
function webhookSecrets(config: Record<string, any>): string[] {
  const extra = config.webhookSecrets;
  const list = Array.isArray(extra)
    ? extra
    : typeof extra === 'string'
      ? extra.split(/[\s,]+/)
      : [];
  return [config.webhookSecret, ...list]
    .map((x) => (typeof x === 'string' ? x.trim() : ''))
    .filter(Boolean);
}
