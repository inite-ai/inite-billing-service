import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { MeteringService } from '../metering.service';
import { periodShare } from './arithmetic';
import {
  assertFlatAmount,
  assertHoldHasKey,
  assertMeteringAvailable,
  assertUnits,
  chargedOnTheseTerms,
  ChargeTerms,
  chargesNothing,
  flatCredits,
  isMetered as metered,
  KEY_REUSED,
} from './pricing';

export interface ConsumeInput {
  userId: string;
  serviceId?: string;
  amount?: number;
  featureCode?: string;
  units?: number;
  modelTier?: string;
  description?: string;
  metadata?: Record<string, any>;
  /**
   * Charge once for this key, however many times the call arrives. Agents
   * retry on their own — a timeout, a dropped connection, a tool the model
   * decides to call again — and without this every retry is a second debit.
   */
  idempotencyKey?: string;
  /**
   * Take the credits now and decide later: the row is written as a `hold`,
   * to be turned into a charge by `settleHold` or given back by
   * `releaseHold`. Needs an idempotency key, which is how the hold is found.
   */
  hold?: boolean;
}

export interface ConsumeResult {
  success: boolean;
  remainingBalance: number;
  error?: string;
  creditsCharged?: number;
  quota?: Record<string, any>;
  /** True when an idempotency key matched an earlier charge and nothing moved. */
  replayed?: boolean;
  /** True when the key matched a hold that is still open: the first call has not finished. */
  pending?: boolean;
  /**
   * True when the key was already used for something else: on another balance
   * of this customer, or on this one for other terms. Nothing moved, and the
   * call is not a retry of the one that paid.
   */
  conflict?: boolean;
  /**
   * With `replayed`, or with `conflict` on the same balance: the charge the
   * key matched, for a caller that binds a key to one call.
   */
  earlier?: { metadata: Record<string, any>; createdAt: Date; amount?: number };
}

/** The unique index on (user_id, idempotency_key) refused a second row for the key. */
function keyAlreadyStored(e: unknown): boolean {
  if ((e as { code?: string } | null)?.code !== 'P2002') return false;
  const target = (e as { meta?: { target?: unknown } }).meta?.target;
  const named = Array.isArray(target) ? target.join(',') : String(target ?? '');
  return named.includes('idempotency_key');
}

/** What `together` hands the work it runs inside its transaction. */
export interface TogetherContext {
  basis: (userId: string, serviceId?: string) => string;
  charge: (data: ConsumeInput) => Promise<ConsumeResult>;
  chargedUnder: (
    userId: string,
    idempotencyKey: string,
  ) => Promise<{ amount: number; createdAt: Date } | null>;
}

/**
 * Credits going out: one charge, what a charge would cost, several charges
 * that stand or fall together, and the charge a key was used for.
 */
export class CreditCharges {
  constructor(
    private readonly prisma: PrismaService,
    private readonly meteringService: MeteringService | undefined,
    private readonly logger: Logger,
  ) {}

  /**
   * Consume credits (called by external services via API).
   *
   * Two modes, response shape is a strict superset of the legacy contract:
   * - Legacy flat: { amount } — behavior unchanged.
   * - Metered:     { featureCode, units, modelTier? } — credits are computed
   *   from the feature registry, quotas are enforced inside the transaction.
   */
  async consume(data: ConsumeInput): Promise<ConsumeResult> {
    assertHoldHasKey(data);
    const isMetered = metered(data);
    if (isMetered) {
      assertMeteringAvailable(this.meteringService);
      assertUnits(data.units);
    } else {
      assertFlatAmount(data.amount);
    }

    // Feature resolution is cached and happens outside the transaction
    const feature = isMetered
      ? await this.meteringService!.resolveFeature(data.featureCode!)
      : null;
    const chargeAmount = feature
      ? this.meteringService!.computeCredits(feature, data.units!, data.modelTier)
      : data.amount!;

    let softCapCrossed: Array<any> = [];

    const charge = () =>
      this.prisma.$transaction((tx) =>
        this.chargeIn(tx, data, feature, chargeAmount, (crossed) => (softCapCrossed = crossed)),
      );
    let result: ConsumeResult;
    try {
      result = await charge();
    } catch (e) {
      // The balance lock keeps two calls with one key apart on one balance.
      // The same key sent at once for two balances of a customer is behind
      // two locks, and the unique index refuses the second insert: its
      // transaction is undone, so nothing of it moved. The first is committed
      // by then, and asking again answers by the rule of a key already used
      // instead of failing the call.
      if (!data.idempotencyKey || !keyAlreadyStored(e)) throw e;
      softCapCrossed = [];
      result = await charge();
    }

    // Post-commit soft-cap warnings (fire-and-forget, Redis-deduped)
    if (result.success && softCapCrossed.length > 0) {
      this.meteringService!.emitSoftCapWarnings(data.userId, softCapCrossed);
    }

    return result;
  }

  /**
   * One charge inside a transaction somebody else opened: the body of
   * `consume`, so that several charges can share one transaction and stand or
   * fall together (see `together`).
   */
  private async chargeIn(
    tx: Prisma.TransactionClient,
    data: ConsumeInput,
    feature: any,
    chargeAmount: number,
    crossed?: (warnings: Array<any>) => void,
    quiet = false,
  ): Promise<ConsumeResult> {
    const isMetered = metered(data);
    let softCapCrossed: Array<any> = [];
    // Row-lock the balance up front to serialize concurrent consumes on the
    // same (userId, serviceId). BOTH paths read the balance, check it, then
    // decrement — without this lock two concurrent requests can each pass the
    // balance check on the same funds and drive the ledger negative
    // (double-spend). The metered path additionally relies on the lock to make
    // its quota evaluation race-free. FOR UPDATE locks the existing row; when
    // no balance row exists the consume fails the check anyway (nothing to
    // over-spend), so locking only existing rows is sufficient here.
    await tx.$queryRaw(Prisma.sql`
      SELECT id FROM billing.credit_balances
      WHERE user_id = ${data.userId}
        AND service_id IS NOT DISTINCT FROM ${data.serviceId ?? null}::uuid
      FOR UPDATE
    `);

    // Behind the same lock: a key already charged is reported as the success
    // it was, without charging again. The unique index is the backstop for
    // anything that reaches here without the lock.
    if (data.idempotencyKey) {
      const already = await tx.creditUsage.findFirst({
        where: { userId: data.userId, idempotencyKey: data.idempotencyKey },
      });
      if (already) {
        const current = await tx.creditBalance.findFirst({
          where: { userId: data.userId, serviceId: data.serviceId ?? null },
        });
        // A key belongs to the balance it was first used on. Found on another
        // balance of this customer, it is another service's charge: not a
        // retry, and nothing of that charge is reported here.
        if (!current || already.creditBalanceId !== current.id) {
          return {
            success: false,
            remainingBalance: current?.balance ?? 0,
            error: KEY_REUSED,
            conflict: true,
          };
        }
        // An open hold is not a charge yet: it may still be given back, so
        // it must not be reported as one a retry can ride on.
        if (already.type === 'hold') {
          return {
            success: false,
            remainingBalance: current.balance,
            error: 'A call with this key is in progress',
            pending: true,
          };
        }
        const earlier = {
          metadata: (already.metadata as Record<string, any> | null) ?? {},
          createdAt: already.createdAt,
          amount: Math.abs(already.amount),
        };
        // The same key for other terms is a different request.
        if (!chargedOnTheseTerms(already, data, chargeAmount)) {
          return {
            success: false,
            remainingBalance: current.balance,
            error: KEY_REUSED,
            conflict: true,
            earlier,
          };
        }
        return {
          success: true,
          remainingBalance: current.balance,
          replayed: true,
          earlier,
          ...(isMetered ? { creditsCharged: Math.abs(already.amount) } : {}),
        };
      }
    }

    const balance = await tx.creditBalance.findFirst({
      where: { userId: data.userId, serviceId: data.serviceId ?? null },
    });

    // Nothing to take: no row, no key kept, whatever the balance is. Asked
    // after the key was looked up, so a key that is in the ledger is answered
    // by its own rule: a retry of the charge it made, or a key used for
    // something else. A key that only ever asked for nothing is not there,
    // and gets this same answer every time.
    if (chargesNothing(data, chargeAmount)) {
      return { success: true, remainingBalance: balance?.balance ?? 0 };
    }

    if (!balance) {
      return {
        success: false,
        remainingBalance: 0,
        error: 'Insufficient credits',
      };
    }

    if (balance.balance < chargeAmount) {
      return {
        success: false,
        remainingBalance: balance.balance,
        error: 'Insufficient credits',
      };
    }

    if (isMetered && feature) {
      const evaluation = await this.meteringService!.evaluateQuotas(tx, {
        userId: data.userId,
        serviceId: data.serviceId,
        balanceId: balance.id,
        featureCode: feature.code,
        featureId: feature.id,
        unitsToAdd: data.units!,
        creditsToAdd: chargeAmount,
      });
      if (evaluation.hardCapHit) {
        // Same non-throwing contract as insufficient credits: no writes
        return {
          success: false,
          remainingBalance: balance.balance,
          error: 'Quota exceeded',
          quota: {
            window: evaluation.hardCapHit.window,
            limitUnits: evaluation.hardCapHit.limitUnits,
            limitCredits: evaluation.hardCapHit.limitCredits,
            usedUnits: evaluation.hardCapHit.usedUnits,
            usedCredits: evaluation.hardCapHit.usedCredits,
          },
        };
      }
      softCapCrossed = evaluation.softCapCrossed;
      crossed?.(softCapCrossed);
    }

    const fromPeriod = periodShare(chargeAmount, balance.periodBalance);

    // Decrement balance, increment totalUsed
    const updated = await tx.creditBalance.update({
      where: { id: balance.id },
      data: {
        balance: { decrement: chargeAmount },
        totalUsed: { increment: chargeAmount },
        // The credits that expire are spent first.
        ...(fromPeriod > 0 ? { periodBalance: { decrement: fromPeriod } } : {}),
      },
    });

    // Create CreditUsage record
    await tx.creditUsage.create({
      data: {
        creditBalanceId: balance.id,
        userId: data.userId,
        amount: -chargeAmount,
        type: data.hold ? 'hold' : 'consume',
        description: data.description ?? (feature ? `${feature.name} usage` : 'Credits consumed'),
        ...(isMetered
          ? {
              featureCode: data.featureCode,
              units: data.units,
              modelTier: data.modelTier ?? null,
            }
          : {}),
        idempotencyKey: data.idempotencyKey ?? null,
        // What a release has to put back into the bucket that expires, and
        // what was held, which a settle for less would otherwise overwrite.
        // And the period it was taken in, read behind the lock taken above:
        // the hold tells by it, when it ends, whether that period is over.
        metadata: data.hold
          ? {
              ...(data.metadata ?? {}),
              held: chargeAmount,
              heldFromPeriod: fromPeriod,
              heldInPeriod: balance.periodSeq ?? 0,
            }
          : (data.metadata ?? {}),
      },
    });

    if (!quiet)
      this.logger.log(
        `${data.hold ? 'Held' : 'Consumed'} ${chargeAmount} credits from user ${data.userId} (service: ${data.serviceId ?? 'global'}${
          isMetered ? `, feature: ${data.featureCode}, units: ${data.units}` : ''
        })`,
      );

    return {
      success: true,
      remainingBalance: updated.balance,
      ...(isMetered || data.hold ? { creditsCharged: chargeAmount } : {}),
    };
  }

  /** What a charge would cost in credits, by the same rules `consume` applies. */
  async creditsFor(data: ChargeTerms): Promise<number> {
    if (!metered(data)) return flatCredits(data.amount);
    assertMeteringAvailable(this.meteringService);
    assertUnits(data.units);
    const feature = await this.meteringService!.resolveFeature(data.featureCode!);
    return this.meteringService!.computeCredits(feature, data.units!, data.modelTier);
  }

  /**
   * Several charges in one transaction, behind the locks of every balance they
   * touch.
   *
   * `work` is given the state of those balances as it stands under the locks
   * (`basis`, one string per balance, which changes whenever the balance
   * does), a `charge` that is `consume` inside this transaction, and a lookup
   * of an earlier charge by key. If `work` throws, nothing it charged stays.
   * With `rollback` nothing stays either way: the charges are run for real and
   * then undone, which is how a list is tried before anybody is asked to
   * approve it.
   *
   * Balances are locked in one order whatever order the charges come in, so
   * two lists over the same customers wait for each other and cannot deadlock.
   */
  async together<T>(
    accounts: Array<{ userId: string; serviceId?: string }>,
    work: (ctx: TogetherContext) => Promise<T>,
    options: { rollback?: boolean } = {},
  ): Promise<T> {
    const keyOf = (userId: string, serviceId?: string) => `${userId}\u0000${serviceId ?? ''}`;
    const distinct = [
      ...new Map(accounts.map((a) => [keyOf(a.userId, a.serviceId), a])).values(),
    ].sort((a, b) => (keyOf(a.userId, a.serviceId) < keyOf(b.userId, b.serviceId) ? -1 : 1));
    const warnings: Array<{ userId: string; crossed: Array<any> }> = [];
    class Undone extends Error {
      constructor(readonly value: T) {
        super('undone');
      }
    }
    let value: T;
    try {
      value = await this.prisma.$transaction(async (tx) => {
        const state = new Map<string, string>();
        for (const a of distinct) {
          const rows = await tx.$queryRaw<
            Array<{
              id: string;
              balance: number;
              period_balance: number;
              total_used: number;
              total_granted: number;
            }>
          >(Prisma.sql`
            SELECT id, balance, period_balance, total_used, total_granted FROM billing.credit_balances
            WHERE user_id = ${a.userId}
              AND service_id IS NOT DISTINCT FROM ${a.serviceId ?? null}::uuid
            FOR UPDATE
          `);
          const row = rows?.[0];
          state.set(
            keyOf(a.userId, a.serviceId),
            row
              ? [row.id, row.balance, row.period_balance, row.total_used, row.total_granted].join(
                  ':',
                )
              : 'none',
          );
        }
        const out = await work({
          basis: (userId, serviceId) => state.get(keyOf(userId, serviceId)) ?? 'none',
          charge: async (data) => {
            const amount = await this.creditsFor(data);
            const feature = data.featureCode
              ? await this.meteringService!.resolveFeature(data.featureCode)
              : null;
            return this.chargeIn(
              tx,
              data,
              feature,
              amount,
              (crossed) => warnings.push({ userId: data.userId, crossed }),
              true,
            );
          },
          chargedUnder: async (userId, idempotencyKey) => {
            const found = await tx.creditUsage.findFirst({
              where: { userId, idempotencyKey, type: { not: 'hold' } },
            });
            return found ? { amount: Math.abs(found.amount), createdAt: found.createdAt } : null;
          },
        });
        // Thrown, so that the transaction undoes what the trial run charged.
        if (options.rollback) throw new Undone(out);
        return out;
      });
    } catch (e) {
      if (e instanceof Undone) return e.value;
      throw e;
    }
    for (const w of warnings)
      if (w.crossed.length) this.meteringService?.emitSoftCapWarnings(w.userId, w.crossed);
    return value;
  }

  /**
   * The charge made under a key, if there is one. For a caller that has to
   * decide before it does any work whether a repeat is the call it charged
   * for: the key alone does not say, what was recorded with it does. An open
   * hold is not a charge and is not returned. With `scope`, only a charge on
   * that service's balance (or the platform-wide one) is.
   */
  async chargeByKey(
    userId: string,
    idempotencyKey: string,
    scope?: { serviceId: string | undefined },
  ): Promise<{ metadata: Record<string, any>; createdAt: Date; amount: number } | null> {
    const row = await this.prisma.creditUsage.findFirst({
      where: {
        userId,
        idempotencyKey,
        type: { not: 'hold' },
        // Asked with a scope, only a charge on that balance answers.
        ...(scope ? { creditBalance: { serviceId: scope.serviceId ?? null } } : {}),
      },
      select: { metadata: true, createdAt: true, amount: true },
    });
    if (!row) return null;
    return {
      metadata: (row.metadata as Record<string, any> | null) ?? {},
      createdAt: row.createdAt,
      amount: Math.abs(row.amount),
    };
  }
}
