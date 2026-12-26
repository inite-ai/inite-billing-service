import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { Treasury } from '@prisma/client';
import { formatUnits, getAddress, isAddress, parseUnits } from 'viem';
import { PrismaService } from '../common/services/prisma.service';
import { loadCryptoSettings } from '../adapters/crypto/crypto-config';
import { RelayerKeys } from '../adapters/crypto/x402/relayer-key';
import { X402_NETWORK } from '../adapters/crypto/x402/protocol';
import { Settlements } from '../adapters/crypto/x402/settlements';
import { CheckoutService } from '../checkout/checkout.service';
import { CheckoutMode } from '../common/dto/checkout.dto';
import { ownTopupAddress } from '../common/topup-product';
import { DAY_MS, TreasuryPayouts } from './treasury-payouts';
import { provisionTreasury } from './treasury-setup';
import { TurnkeyWallets } from './turnkey-wallets';
import { usdcBalanceOf } from './wallet-chain';

/** The product a card top-up is an order for; one price per amount. */
export const TOPUP_PRODUCT = 'inite-wallet-topup';

/**
 * USDC a paid top-up order is owed, in base units: the amount the order was
 * paid at, and never above its list price. Nothing for an order that is not
 * in dollars or was paid nothing.
 */
export function payoutValue(order: {
  amount: unknown;
  currency?: string | null;
  price: { amount: unknown };
}): bigint {
  if (order.currency && order.currency.toUpperCase() !== 'USD') return 0n;
  const units = (v: unknown) => {
    const text = String(v ?? '');
    return /^\d+(\.\d{1,6})?$/.test(text) ? parseUnits(text, 6) : 0n;
  };
  const paid = units(order.amount);
  const listed = units(order.price.amount);
  return paid < listed ? paid : listed;
}
export const TOPUP_AMOUNTS = ['10', '25', '50', '100'] as const;
const topupPrice = (amount: string) => `${TOPUP_PRODUCT}-usd-${amount}`;

/**
 * Card top-ups of INITE wallets, paid out of INITE's treasury.
 *
 * A card can't put USDC on an address: the card rails (lava.top, Stripe) pay
 * INITE. So a top-up is an ordinary order for "INITE wallet top-up, $N"; once
 * it is paid, billing sends N USDC from the treasury to the wallet.
 *
 * The treasury is a Turnkey sub-organization made here with a root key that
 * is used for setup and never stored. Setup adds one signer whose policy lets
 * it sign USDC TransferWithAuthorization on Base of at most `perTransfer` and
 * nothing else; billing keeps only that signer's key. Turnkey can't count a
 * day, so billing holds payouts past `dailyLimit` (status "held") for an
 * admin to look at. The treasury holds what the owner sends it, no more.
 */
@Injectable()
export class TreasuryService {
  private readonly logger = new Logger(TreasuryService.name);
  private readonly turnkey = new TurnkeyWallets();
  private readonly keys: RelayerKeys;
  private readonly settlements: Settlements;
  private readonly payouts: TreasuryPayouts;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly checkout: CheckoutService,
  ) {
    this.keys = new RelayerKeys(prisma);
    this.settlements = new Settlements(prisma);
    this.payouts = new TreasuryPayouts(prisma, this.settlements, this.turnkey, this.logger);
  }

  current(): Promise<Treasury | null> {
    return this.prisma.treasury.findFirst({ where: { retiredAt: null } });
  }

  async status() {
    const t = await this.current();
    if (!t) return { treasury: null };
    const [balance, sent, recent] = await Promise.all([
      this.balance(t.address as `0x${string}`).catch(() => null),
      this.payouts.sentSince(t.id, new Date(Date.now() - DAY_MS)),
      this.prisma.treasuryPayout.findMany({
        where: { treasuryId: t.id },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
    ]);
    return {
      treasury: {
        address: t.address,
        network: X402_NETWORK,
        balance: balance === null ? null : formatUnits(balance, 6),
        perTransfer: t.perTransfer,
        dailyLimit: t.dailyLimit,
        sentLast24h: formatUnits(sent, 6),
        fund: `Send USDC on Base to ${t.address}. Card top-ups are paid out of it.`,
      },
      payouts: recent.map((p) => ({
        orderId: p.orderId,
        to: p.to,
        amount: formatUnits(BigInt(p.valueRaw), 6),
        status: p.status,
        txHash: p.txHash,
        error: p.error,
        at: p.createdAt,
      })),
    };
  }

  /** Make the treasury (once) and the top-up product with its prices. */
  async setUp(input: { perTransfer?: string; dailyLimit?: string } = {}) {
    await this.ensureProduct();
    if (await this.current()) return this.status();
    const settings = await loadCryptoSettings(this.prisma);
    const organizationId = settings?.x402.organizationId;
    const billingKey = await this.keys.current();
    if (!organizationId || !billingKey) {
      throw new ServiceUnavailableException('Set up Turnkey in admin → Crypto first');
    }
    const perTransfer = amount(input.perTransfer ?? '500');
    const dailyLimit = amount(input.dailyLimit ?? '500');

    const { opened, turnkeyUserId, signer } = await provisionTreasury(
      this.turnkey,
      organizationId,
      billingKey,
      perTransfer,
    );
    await this.prisma.treasury.create({
      data: {
        subOrganizationId: opened.subOrganizationId,
        address: opened.address,
        turnkeyUserId,
        signerPublicKey: signer.publicKey,
        signerPrivateKey: signer.privateKey,
        perTransfer,
        dailyLimit,
      },
    });
    this.logger.log(`Treasury set up: ${opened.address}`);
    return this.status();
  }

  /** The product "INITE wallet top-up", one USD price per amount; grants nothing. */
  async ensureProduct() {
    const product = await this.prisma.product.upsert({
      where: { code: TOPUP_PRODUCT },
      create: {
        code: TOPUP_PRODUCT,
        name: 'INITE wallet top-up',
        moduleScope: 'wallet',
        type: 'one_time',
        isActive: true,
        metadata: {
          walletTopup: true,
          entitlements: [],
          i18n: {
            ru: { name: 'Пополнение кошелька INITE' },
            pt: { name: 'Recarga da carteira INITE' },
            es: { name: 'Recarga de la billetera INITE' },
          },
        },
      },
      update: {},
    });
    for (const a of TOPUP_AMOUNTS) {
      await this.prisma.price.upsert({
        where: { code: topupPrice(a) },
        create: {
          productId: product.id,
          code: topupPrice(a),
          currency: 'USD',
          amount: Number(a),
          isActive: true,
        },
        update: {},
      });
    }
  }

  /** A person on the fund page pays $N by card for this wallet: the order to pay. */
  async startCardTopup(address: string, amountUsd: string, locale?: string) {
    if (!(TOPUP_AMOUNTS as readonly string[]).includes(amountUsd)) {
      throw new BadRequestException(`A card top-up is ${TOPUP_AMOUNTS.join(', ')} USD`);
    }
    if (!(await this.current())) {
      throw new ServiceUnavailableException('Card top-ups are not available yet');
    }
    if (!isAddress(address, { strict: false })) throw new NotFoundException('Not an INITE wallet');
    const wallet = await this.prisma.wallet.findUnique({ where: { address: getAddress(address) } });
    if (!wallet) throw new NotFoundException('Not an INITE wallet');
    const back = `${(this.config.get<string>('FRONTEND_URL') || 'https://billing.inite.ai').replace(/\/$/, '')}/fund/${wallet.address}`;
    const session = await this.checkout.createSession(wallet.ownerDid, {
      priceCode: topupPrice(amountUsd),
      mode: CheckoutMode.PAYMENT,
      successUrl: back,
      errorUrl: back,
      metadata: { walletTopup: { address: wallet.address } },
      ...(locale ? { locale } : {}),
    } as any);
    return { checkoutUrl: session.checkoutUrl, sessionId: session.sessionId };
  }

  /**
   * Paid card top-ups get their USDC; runs every minute and on demand.
   *
   * Exactly once, whatever crashes or runs twice:
   * - one payout row per order (unique order_id), made under a per-treasury
   *   lock that also counts the daily limit, so two runs can't both pass it;
   * - each attempt's EIP-3009 nonce and expiry are saved before signing;
   * - an attempt that failed or got stuck is retried only when the chain says
   *   its nonce was never used and its authorization has expired: from then
   *   on it can never be executed, so a new attempt can't double the payout.
   *   A used nonce means it was paid: marked mined.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async payOut(): Promise<void> {
    const t = await this.current();
    if (!t) return;
    await this.payouts.reconcile(t);
    // Payouts made but never attempted (no relayer at the time).
    for (const p of await this.prisma.treasuryPayout.findMany({
      where: { treasuryId: t.id, status: 'signing', nonce: null },
      take: 20,
    })) {
      await this.payouts.attempt(t, p.id);
    }
    const paid = await this.prisma.order.findMany({
      where: {
        status: 'paid',
        price: { product: { code: TOPUP_PRODUCT } },
        createdAt: { gte: new Date(Date.now() - 30 * DAY_MS) },
        // Orders that have no payout yet.
        NOT: {
          id: {
            in: (await this.prisma.treasuryPayout.findMany({ select: { orderId: true } })).map(
              (p) => p.orderId,
            ),
          },
        },
      },
      include: { price: true },
      take: 20,
    });
    for (const order of paid) {
      // Only to the buyer's own INITE wallet: an order naming any other
      // address is left unpaid for an admin to look at.
      const to = await ownTopupAddress(this.prisma, order.userId, order.metadata);
      if (!to) {
        this.logger.warn(`Top-up order ${order.id} names no wallet of its buyer: not paid out`);
        continue;
      }
      // What the buyer paid, never the list price: an order whose amount was
      // lowered after it was priced must not be paid out in full.
      const value = payoutValue(order);
      if (value <= 0n) continue;
      const payout = await this.payouts.open(t, order.id, to, value);
      if (payout?.status === 'signing') await this.payouts.attempt(t, payout.id);
    }
  }

  /**
   * Pay money back to a person's INITE wallet for an order that is not a
   * top-up — a stake released or cancelled (src/commitments). The same rules
   * as a top-up: one payout per order whatever runs twice, the per-transfer
   * policy in Turnkey, the daily limit (over it the payout is held for an
   * admin). Returns null when there is no treasury yet; the caller retries.
   */
  async payOrderToWallet(orderId: string, address: string, amountUsd: string) {
    const t = await this.current();
    if (!t) return null;
    if (!isAddress(address, { strict: false })) throw new BadRequestException('Not an address');
    const existing = await this.prisma.treasuryPayout.findUnique({ where: { orderId } });
    if (existing) return existing;
    const payout = await this.payouts.open(
      t,
      orderId,
      getAddress(address),
      parseUnits(amountUsd, 6),
    );
    if (payout?.status === 'signing') await this.payouts.attempt(t, payout.id);
    return this.prisma.treasuryPayout.findUnique({ where: { orderId } });
  }

  private async balance(address: `0x${string}`): Promise<bigint> {
    return usdcBalanceOf(this.prisma, address);
  }
}

function amount(raw: string): string {
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(raw) || Number(raw) <= 0) {
    throw new BadRequestException('Limits are USDC amounts, e.g. "500"');
  }
  return raw;
}
