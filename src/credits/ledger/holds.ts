import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import {
  actualUsage,
  givenBack,
  heldFromPeriod,
  periodLeftAfterCharge,
  settledCharge,
} from './arithmetic';
import { expiredOfHold, HOLD_EXPIRY_ROW, TURNOVER_ROW } from './expiry';

/**
 * The idempotency keys of holds taken through `/v1/credits/holds`, as stored:
 * `hold:<serviceId>:<the caller's key>`. Namespaced by service so two
 * services' keys never meet on the same customer, and so the gateway's
 * stale-hold sweep (which knows nothing of a hold's own TTL) leaves them alone.
 */
export const HOLD_KEY_PREFIX = 'hold:';

export interface SettleHoldInput {
  userId: string;
  idempotencyKey: string;
  /** What the work did cost, when that is less than was held. Whole credits. */
  amount?: number;
  /** The units the work used, recorded on the charge in place of the units held. */
  units?: number;
  modelTier?: string;
}

export interface ReleaseHoldInput {
  userId: string;
  idempotencyKey: string;
  /**
   * Keep the row as a `release` of zero credits instead of deleting it, with
   * why and how much went back. For holds a caller addresses by id
   * (`/v1/credits/holds/:id`): a second release, a settle after it and a
   * retried create with the same key then find the hold's end, not nothing.
   * The gateway's holds are deleted as before, which frees their key.
   */
  keep?: { reason: 'released' | 'expired' };
}

/**
 * How a hold ends in the ledger: it becomes the charge, or its credits go
 * back. Taking one is a charge written as a `hold` (see `CreditCharges`);
 * the holds a service addresses by id are `CreditHoldsService`, which ends
 * them through here.
 */
export class CreditHoldLedger {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: Logger,
  ) {}

  /**
   * The work a hold was taken for was done: the hold becomes the charge.
   * Nothing moves, the credits left the balance when the hold was made.
   * False when there is no open hold under this key (already settled, or
   * released by the sweep).
   */
  async settleHold(data: SettleHoldInput): Promise<boolean> {
    if (data.amount !== undefined) return this.settleHoldFor(data.amount, data);
    const settled = await this.prisma.creditUsage.updateMany({
      where: { userId: data.userId, idempotencyKey: data.idempotencyKey, type: 'hold' },
      data: { type: 'consume', ...actualUsage(data) },
    });
    return settled.count > 0;
  }

  /**
   * The work cost less than was held: the hold becomes a charge of `actual`
   * and the rest goes back.
   *
   * Not a grant either: what goes back is the difference between one open
   * hold and its charge, once, behind the balance's row lock. `actual` is
   * clamped to what was held, so this can never charge more than the hold or
   * give back more than it took. The hold took from the period's credits
   * first, so the charge is counted against those first, and what returns to
   * the period is what the charge left of them, unless the period has turned
   * over since (the same rule as releaseHold).
   */
  private async settleHoldFor(
    actual: number,
    data: { userId: string; idempotencyKey: string; units?: number; modelTier?: string },
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const found = await tx.creditUsage.findFirst({
        where: { userId: data.userId, idempotencyKey: data.idempotencyKey, type: 'hold' },
      });
      if (!found) return false;
      await tx.$queryRaw(Prisma.sql`
        SELECT id FROM billing.credit_balances WHERE id = ${found.creditBalanceId}::uuid FOR UPDATE
      `);
      const held = Math.abs(found.amount);
      const charge = settledCharge(actual, held);
      // Read again behind the lock: a release or another settle may have won.
      const settled = await tx.creditUsage.updateMany({
        where: { id: found.id, type: 'hold' },
        data: {
          type: 'consume',
          amount: found.amount < 0 ? -charge : charge,
          ...actualUsage(data),
        },
      });
      if (settled.count === 0) return false;
      const back = held - charge;
      if (back === 0) return true;

      const fromPeriod = heldFromPeriod(found.metadata, held);
      const periodBack = periodLeftAfterCharge(fromPeriod, charge);
      const turnedOver =
        periodBack > 0
          ? await tx.creditUsage.findFirst({
              where: {
                creditBalanceId: found.creditBalanceId,
                type: TURNOVER_ROW,
                createdAt: { gt: found.createdAt },
              },
              select: { id: true },
            })
          : null;
      const ended = givenBack(back, periodBack, !!turnedOver);
      const returned = await this.recordExpired(tx, found, ended.expired);
      const give = ended.give + returned;
      const toPeriod = ended.toPeriod + returned;
      const expired = ended.expired - returned;
      await tx.creditBalance.update({
        where: { id: found.creditBalanceId },
        data: {
          balance: { increment: give },
          totalUsed: { decrement: back },
          // What expired leaves `totalGranted`, as it does at a turnover.
          ...(expired > 0 ? { totalGranted: { decrement: expired } } : {}),
          ...(toPeriod > 0 ? { periodBalance: { increment: toPeriod } } : {}),
        },
      });
      this.logger.log(
        `Settled a hold of ${held} credits for ${charge} for user ${data.userId}, ${give} back`,
      );
      return true;
    });
  }

  /**
   * Period credits a hold was keeping when its period turned over, and did
   * not use: they are gone, and the ledger says so.
   *
   * The hold took them out of `balance` and into `totalUsed`. Ending it takes
   * them out of `totalUsed` again and out of the ledger rows (the hold's row
   * shrinks or goes), but they do not return to `balance`. Without a row and
   * without leaving `totalGranted`, `balance` was short of both
   * `totalGranted - totalUsed` and the sum of its rows by these credits, for
   * good. The row names the grant they were part of, so a refund of that
   * grant does not take them a second time.
   */
  private async recordExpired(
    tx: Prisma.TransactionClient,
    hold: { id: string; creditBalanceId: string; userId: string; createdAt: Date },
    expired: number,
  ): Promise<number> {
    const { parts, returned } = await expiredOfHold(
      tx,
      hold.creditBalanceId,
      expired,
      hold.createdAt,
    );
    for (const part of parts) {
      await tx.creditUsage.create({
        data: {
          creditBalanceId: hold.creditBalanceId,
          userId: hold.userId,
          amount: -part.amount,
          type: HOLD_EXPIRY_ROW,
          description: `Hold ended after its period: ${part.amount} credits expired`,
          metadata: { expiredGrantId: part.grantId, holdId: hold.id },
        },
      });
    }
    return returned;
  }

  /**
   * The work a hold was taken for was not done: put its credits back.
   *
   * This is not a grant. It can only undo one open hold, for exactly what
   * that hold took, once: the row is deleted in the same transaction that
   * restores the balance, behind the balance's row lock, so a second release
   * or a release racing a settle finds nothing to undo.
   */
  async releaseHold(data: ReleaseHoldInput): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const found = await tx.creditUsage.findFirst({
        where: { userId: data.userId, idempotencyKey: data.idempotencyKey, type: 'hold' },
      });
      if (!found) return false;
      await tx.$queryRaw(Prisma.sql`
        SELECT id FROM billing.credit_balances WHERE id = ${found.creditBalanceId}::uuid FOR UPDATE
      `);
      const amount = Math.abs(found.amount);
      // Read again behind the lock: a settle may have won.
      const removed = data.keep
        ? await tx.creditUsage.updateMany({
            where: { id: found.id, type: 'hold' },
            data: { type: 'release', amount: 0 },
          })
        : await tx.creditUsage.deleteMany({ where: { id: found.id, type: 'hold' } });
      if (removed.count === 0) return false;
      const fromPeriod = heldFromPeriod(found.metadata, amount);
      // If the period turned over while the hold was open, the part taken
      // from the expiring bucket expired with it and is not put back: giving
      // it back would hand out credits of a period that has ended.
      const turnedOver =
        fromPeriod > 0
          ? await tx.creditUsage.findFirst({
              where: {
                creditBalanceId: found.creditBalanceId,
                type: TURNOVER_ROW,
                createdAt: { gt: found.createdAt },
              },
              select: { id: true },
            })
          : null;
      const ended = givenBack(amount, fromPeriod, !!turnedOver);
      const returned = await this.recordExpired(tx, found, ended.expired);
      const back = ended.give + returned;
      const toPeriod = ended.toPeriod + returned;
      const expired = ended.expired - returned;
      if (data.keep) {
        await tx.creditUsage.update({
          where: { id: found.id },
          data: {
            metadata: {
              ...((found.metadata as Record<string, any> | null) ?? {}),
              held: amount,
              released: back,
              ...(expired > 0 ? { expired } : {}),
              releaseReason: data.keep.reason,
              releasedAt: new Date().toISOString(),
            },
          },
        });
      }
      await tx.creditBalance.update({
        where: { id: found.creditBalanceId },
        data: {
          balance: { increment: back },
          totalUsed: { decrement: amount },
          // What expired leaves `totalGranted`, as it does at a turnover.
          ...(expired > 0 ? { totalGranted: { decrement: expired } } : {}),
          ...(toPeriod > 0 ? { periodBalance: { increment: toPeriod } } : {}),
        },
      });
      this.logger.log(`Released a hold of ${amount} credits for user ${data.userId}`);
      return true;
    });
  }

  /**
   * Holds nobody settled or released: the process that took them died between
   * the hold and the answer. Older than `olderThanMs` they are given back.
   * The age has to exceed the longest a held call can run, or a call still in
   * flight would be answered unpaid.
   */
  async releaseStaleHolds(olderThanMs: number, limit = 200): Promise<number> {
    const stale = await this.prisma.creditUsage.findMany({
      where: {
        type: 'hold',
        createdAt: { lt: new Date(Date.now() - olderThanMs) },
        // A hold taken through /v1/credits/holds names its own expiry and is
        // given back by CreditHoldsService when that passes, not at this age.
        // NOT (key LIKE 'hold:%') is never true of a null key either.
        idempotencyKey: { not: { startsWith: HOLD_KEY_PREFIX } },
      },
      select: { userId: true, idempotencyKey: true },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
    let released = 0;
    for (const hold of stale) {
      if (await this.releaseHold({ userId: hold.userId, idempotencyKey: hold.idempotencyKey! })) {
        released += 1;
      }
    }
    if (released > 0) this.logger.warn(`Released ${released} stale credit hold(s)`);
    return released;
  }
}
