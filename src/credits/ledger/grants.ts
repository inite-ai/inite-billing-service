import { Logger } from '@nestjs/common';
import { CreditBalance, Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { OutboxService } from '../../outbox/outbox.service';
import type { CreditGrantSource } from '../credit-company';
import {
  CREDITS_GRANTED,
  CREDITS_REVOKED,
  creditGrantedPayload,
  creditRevokedPayload,
} from '../credit-events';
import { expiredOfGrant, periodLeft } from './arithmetic';
import { lockBalance } from './balances';
import { burnedByGrant } from './burns';
import { expiredGrants, EXPIRY_ROWS, holdsPeriodCredits, TURNOVER_ROW } from './expiry';

/**
 * What makes a grant happen once: the order that paid for it, or, where no
 * order did (a trial), a reference its caller derives from what the grant is
 * for. A grant names at least one; one that names neither is refused, because
 * nothing could tell its retry from a second grant.
 */
export interface GrantedFor {
  orderId?: string;
  /** Up to 200 characters, the same for every retry of the same grant. */
  reference?: string;
}

export const GRANT_NEEDS_REFERENCE = 'A grant needs an orderId or a reference';
export const GRANT_KEY_PREFIX = 'grant:';

/** The key a referenced grant's row is stored under: one per balance and reference. */
export function grantKey(balanceId: string, reference: string): string {
  return `${GRANT_KEY_PREFIX}${balanceId}:${reference}`;
}

function assertGrantedFor(data: GrantedFor): void {
  const reference = data.reference;
  if (!data.orderId && !reference) throw new Error(GRANT_NEEDS_REFERENCE);
  if (reference !== undefined && (reference.length < 1 || reference.length > 200)) {
    throw new Error('A grant reference is 1 to 200 characters');
  }
}

export interface GrantInput extends GrantedFor {
  userId: string;
  serviceId?: string;
  amount: number;
  description?: string;
  resetsAt?: Date;
  /** `period` credits expire with the next period; the default never do. */
  bucket?: 'period' | 'purchased';
  source?: CreditGrantSource;
}

export interface PeriodResetInput extends GrantedFor {
  userId: string;
  serviceId?: string;
  newBalance: number;
  resetsAt: Date;
  source?: CreditGrantSource;
}

export interface RevokeGrantInput {
  userId: string;
  serviceId?: string;
  amount: number;
  orderId: string;
  reason?: string;
  /**
   * The ledger row being revoked; a grant is revoked once. Without it the
   * revocation is made once per order on the balance.
   */
  grant?: { id: string; metadata?: unknown };
}

/**
 * Credits coming in and going back out with the order that paid for them:
 * a grant, the start of a period, and the revocation of a refunded grant.
 * Each runs on the transaction it is given, or opens its own.
 */
export class CreditGrants {
  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    private readonly logger: Logger,
  ) {}

  /**
   * Behind the balance lock: whether this order, or this reference, has
   * granted its credits already.
   */
  private async alreadyGranted(db: any, balanceId: string, data: GrantedFor): Promise<boolean> {
    const { orderId, reference } = data;
    if (orderId) {
      const row = await db.creditUsage.findFirst({
        where: { creditBalanceId: balanceId, orderId, type: 'grant' },
      });
      if (row) {
        this.logger.warn(`Credits for order ${orderId} were already granted — skipping`);
        return true;
      }
    }
    if (reference) {
      const row = await db.creditUsage.findFirst({
        where: { creditBalanceId: balanceId, idempotencyKey: grantKey(balanceId, reference) },
      });
      if (row) {
        this.logger.warn(`Credits for ${reference} were already granted — skipping`);
        return true;
      }
    }
    return false;
  }

  /** The ledger row of a grant, and its event in the same transaction. */
  private async recordGrant(
    db: any,
    balance: CreditBalance,
    grant: {
      amount: number;
      bucket: 'period' | 'purchased';
      /** The balance's period this grant is made in; for a turnover's grant, the period it opens. */
      inPeriod: number;
      description: string;
      orderId?: string;
      reference?: string;
      source?: CreditGrantSource;
    },
  ): Promise<void> {
    const { source } = grant;
    const periodStart = source?.periodStart?.toISOString() ?? null;
    const periodEnd = source?.periodEnd?.toISOString() ?? null;
    const companyId = source?.companyId ?? null;
    const row = await db.creditUsage.create({
      data: {
        creditBalanceId: balance.id,
        userId: balance.userId,
        amount: grant.amount,
        type: 'grant',
        description: grant.description,
        orderId: grant.orderId ?? null,
        // The unique index on (user, key) is the backstop for a referenced
        // grant that reaches here twice.
        idempotencyKey: grant.reference ? grantKey(balance.id, grant.reference) : null,
        metadata: {
          bucket: grant.bucket,
          // Read behind the balance lock, like a hold's `heldInPeriod`: a hold
          // that ends tells by these two numbers, not by two rows' times,
          // whether this grant was there to take from (`grantedBeforeHold`).
          grantedInPeriod: grant.inPeriod,
          ...(source ? { source: source.source, periodStart, periodEnd, companyId } : {}),
        },
      },
    });
    // Built from the row as stored, as GET /v1/service-credits/grants builds it.
    const payload = creditGrantedPayload(row);
    if (!payload) return;
    await this.outbox.emit(CREDITS_GRANTED, payload, { serviceId: balance.serviceId, tx: db });
  }

  /**
   * Grant credits (on subscription payment or one-time purchase).
   *
   * Pass `tx` to run inside an existing transaction (e.g. the payment
   * fulfilment tx) so the grant commits or rolls back atomically with the
   * order — otherwise a rollback leaves phantom credits and a grant failure is
   * invisible to the paid order. Called standalone, it opens its own tx.
   */
  async grant(data: GrantInput, tx?: Prisma.TransactionClient): Promise<CreditBalance> {
    assertGrantedFor(data);
    const run = async (db: Prisma.TransactionClient) => {
      const balance = await lockBalance(db, data.userId, data.serviceId);
      if (await this.alreadyGranted(db, balance.id, data)) return balance;

      // `balance` is the total of both buckets; what is not period is purchased.
      const updated = await db.creditBalance.update({
        where: { id: balance.id },
        data: {
          balance: { increment: data.amount },
          totalGranted: { increment: data.amount },
          ...(data.bucket === 'period' ? { periodBalance: { increment: data.amount } } : {}),
          resetsAt: data.resetsAt ?? balance.resetsAt,
        },
      });

      await this.recordGrant(db, balance, {
        amount: data.amount,
        bucket: data.bucket ?? 'purchased',
        inPeriod: balance.periodSeq ?? 0,
        description: data.description ?? 'Credits granted',
        orderId: data.orderId,
        reference: data.reference,
        source: data.source,
      });

      this.logger.log(
        `Granted ${data.amount} credits to user ${data.userId} (service: ${data.serviceId ?? 'global'})`,
      );

      return updated;
    };

    return tx ? run(tx) : this.prisma.$transaction(run);
  }

  /**
   * Start a credit period (on subscription payment): what is left of the last
   * period expires, purchased credits stay.
   *
   * `orderId` is stamped on the ledger rows so a later refund of that order can
   * find what this period granted. Without it the subscription grant was
   * anonymous, and refunding a subscription payment took back nothing at all.
   */
  async resetForPeriod(
    data: PeriodResetInput,
    tx?: Prisma.TransactionClient,
  ): Promise<CreditBalance> {
    assertGrantedFor(data);
    const run = async (db: Prisma.TransactionClient) => {
      const balance = await lockBalance(db, data.userId, data.serviceId);
      if (await this.alreadyGranted(db, balance.id, data)) return balance;

      // Only what is left of the period expires. Purchased credits stay, and a
      // negative period bucket (a refunded grant that was already spent) is a
      // debt the new grant settles.
      const expired = periodLeft(balance.periodBalance);
      // Every row of a turnover names the period it ends (`endsPeriod`, the
      // count before this turnover adds one), so that what is asked later of
      // a refund, "did this turnover come after it", is answered by count
      // and not by two rows' times (see `expiredOfHold`).
      // One row per grant the expired credits belonged to, so that a refund
      // of any of them finds what it has already lost. Stamped whole on the
      // latest grant, as it used to be, a period with two grants in it (a
      // trial and a renewal, a top-up of the period) had the earlier one
      // refunded in full although part of it had expired.
      for (const part of await expiredGrants(db, balance.id, expired)) {
        await db.creditUsage.create({
          data: {
            creditBalanceId: balance.id,
            userId: data.userId,
            amount: -part.amount,
            type: TURNOVER_ROW,
            description: `Period reset: ${part.amount} credits expired`,
            orderId: data.orderId ?? null,
            metadata: { expiredGrantId: part.grantId, endsPeriod: balance.periodSeq },
          },
        });
      }
      // Nothing was left to expire, but a hold is keeping credits of the
      // period that ends here. The hold tells that its period is over by a
      // `reset` row newer than itself, so one is written for nothing: without
      // it the hold's credits went back into the new period when it ended.
      if (expired === 0 && (await holdsPeriodCredits(db, balance.id))) {
        await db.creditUsage.create({
          data: {
            creditBalanceId: balance.id,
            userId: data.userId,
            amount: 0,
            type: TURNOVER_ROW,
            description: 'Period reset: nothing left to expire, credits still held',
            orderId: data.orderId ?? null,
            // A bucket in debt while credits are held: part of the debt may
            // be held credits a refund took, which their hold gives back when
            // it ends (see `expiredOfHold`). The new grant settles it for now.
            metadata: {
              expiredGrantId: null,
              endsPeriod: balance.periodSeq,
              ...(balance.periodBalance < 0 ? { periodDebt: -balance.periodBalance } : {}),
            },
          },
        });
      }

      const change = data.newBalance - expired;
      const updated = await db.creditBalance.update({
        where: { id: balance.id },
        data: {
          balance: { increment: change },
          periodBalance: { increment: change },
          // Expired credits leave `totalGranted`, so balance = granted - used.
          totalGranted: { increment: change },
          // The turnover, counted: an open hold compares this with the
          // number it was taken in.
          periodSeq: { increment: 1 },
          resetsAt: data.resetsAt,
        },
      });

      await this.recordGrant(db, balance, {
        amount: data.newBalance,
        bucket: 'period',
        // The period this turnover opens: one more than the one it ends.
        inPeriod: (balance.periodSeq ?? 0) + 1,
        description: `Period reset: ${data.newBalance} credits granted`,
        orderId: data.orderId,
        reference: data.reference,
        source: data.source,
      });

      this.logger.log(
        `Reset credits for user ${data.userId} (service: ${data.serviceId ?? 'global'}): period balance ${data.newBalance}`,
      );

      return updated;
    };

    return tx ? run(tx) : this.prisma.$transaction(run);
  }

  /**
   * Take back credits that an order paid for, because that order was refunded.
   *
   * This replaces a method called `refund`, which incremented the balance. The
   * name was read as "refund the credits to the user" while its only caller was
   * the order-refund path, where the money is going back to the customer and
   * the credits have to go the other way. A customer who bought 100 credits and
   * asked for their money back was left with 200.
   *
   * `totalGranted` comes down with the balance so that
   * `balance = totalGranted - totalUsed` still holds; incrementing it, as the
   * old method did, corrupted that identity as well.
   *
   * The balance is allowed to go negative when the credits have already been
   * spent. That is the true state — the customer consumed value they no longer
   * paid for — and `consume` refuses to spend from it, so the debt has to be
   * settled by a grant before they can continue.
   */
  async revokeGrant(data: RevokeGrantInput, tx?: Prisma.TransactionClient): Promise<CreditBalance> {
    const run = async (db: Prisma.TransactionClient) => {
      const balance = await lockBalance(db, data.userId, data.serviceId);
      const { grant } = data;
      // Grants made before the buckets have no metadata and are purchased.
      const meta = (grant?.metadata ?? {}) as Record<string, any>;
      let expired = 0;
      if (grant) {
        const revoked = await db.creditUsage.findFirst({
          where: {
            creditBalanceId: balance.id,
            type: 'purchase_reversal',
            metadata: { path: ['grantId'], equals: grant.id },
          },
        });
        if (revoked) return balance;
        // What already expired with its period is gone: taking it again would
        // come out of a later period or a purchase. Both kinds of expiry
        // count: at the turnover, and with a hold that ended after it.
        const expiries = await db.creditUsage.findMany({
          where: {
            creditBalanceId: balance.id,
            type: { in: EXPIRY_ROWS },
            metadata: { path: ['expiredGrantId'], equals: grant.id },
          },
        });
        expired = expiredOfGrant(expiries, data.amount);
        // What an operator burned of this grant left the balance with the
        // debit. Taking it again would take it twice.
        const burned = (await burnedByGrant(db, balance.id)).get(grant.id) ?? 0;
        expired = Math.min(expired + burned, data.amount);
      } else {
        // No grant row to mark as revoked: the order is the key. An order
        // revoked this way once is not revoked again by a replay.
        const reversals = await db.creditUsage.findMany({
          where: { creditBalanceId: balance.id, type: 'purchase_reversal', orderId: data.orderId },
        });
        if (reversals.some((r: { metadata: unknown }) => !(r.metadata as any)?.grantId)) {
          this.logger.warn(`Credits for order ${data.orderId} were already revoked — skipping`);
          return balance;
        }
      }
      const take = data.amount - expired;

      const updated = await db.creditBalance.update({
        where: { id: balance.id },
        data: {
          balance: { decrement: take },
          totalGranted: { decrement: take },
          ...(meta.bucket === 'period' ? { periodBalance: { decrement: take } } : {}),
        },
      });

      await db.creditUsage.create({
        data: {
          creditBalanceId: balance.id,
          userId: data.userId,
          // Negative, like `reset`: the ledger reads as a running total, and a
          // positive number here would sum as if credits had been added.
          amount: take === 0 ? 0 : -take,
          type: 'purchase_reversal',
          description: data.reason ?? `Revoked: order ${data.orderId} refunded`,
          orderId: data.orderId,
          // The period the refund was made in, behind the lock: a turnover
          // that ends this period or a later one came after the refund.
          metadata: {
            ...(grant ? { grantId: grant.id } : {}),
            revokedInPeriod: balance.periodSeq,
          },
        },
      });

      if (grant) {
        await this.outbox.emit(
          CREDITS_REVOKED,
          creditRevokedPayload({
            grant: { id: grant.id, amount: data.amount, metadata: grant.metadata },
            userId: data.userId,
            orderId: data.orderId,
          }),
          { serviceId: balance.serviceId, tx: db },
        );
      }

      if (updated.balance < 0) {
        this.logger.warn(
          `Revoked ${take} credits from user ${data.userId} for refunded order ${data.orderId}: balance is now ${updated.balance} (they had already been spent)`,
        );
      } else {
        this.logger.log(
          `Revoked ${take} credits from user ${data.userId} for refunded order ${data.orderId}`,
        );
      }

      return updated;
    };

    return tx ? run(tx) : this.prisma.$transaction(run);
  }
}
