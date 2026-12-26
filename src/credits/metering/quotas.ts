import { BadRequestException } from '@nestjs/common';
import { Prisma, FeatureQuota } from '@prisma/client';

/**
 * Quotas of metered usage: where a quota's window starts, and whether a
 * consume about to be made would cross a hard or a soft cap. Reads only, on
 * the transaction of the consume.
 */
export interface QuotaEvaluation {
  hardCapHit?: {
    quotaId: string;
    window: string;
    limitUnits: number | null;
    limitCredits: number | null;
    usedUnits: number;
    usedCredits: number;
  };
  softCapCrossed: Array<{
    quotaId: string;
    window: string;
    windowStart: Date;
    softCapPct: number;
    usagePct: number;
    featureCode: string | null;
  }>;
}

/** Where a window starts: `getWindowStart`, or the caller's own way to it. */
export type WindowStart = (
  tx: Prisma.TransactionClient,
  window: string,
  balanceId: string,
) => Promise<Date>;

export async function getWindowStart(
  tx: Prisma.TransactionClient,
  window: string,
  balanceId: string,
): Promise<Date> {
  const now = new Date();
  switch (window) {
    case 'day':
      return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    case 'week': {
      const day = now.getUTCDay() || 7; // Monday-based
      const monday = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - day + 1),
      );
      return monday;
    }
    case 'month':
      return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    case 'billing_period': {
      const lastReset = await tx.creditUsage.findFirst({
        where: {
          creditBalanceId: balanceId,
          type: { in: ['reset', 'grant'] },
        },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      if (lastReset) return lastReset.createdAt;
      const balance = await tx.creditBalance.findUnique({
        where: { id: balanceId },
        select: { createdAt: true },
      });
      return balance?.createdAt ?? new Date(0);
    }
    default:
      throw new BadRequestException(`Unknown quota window: ${window}`);
  }
}

/**
 * Evaluate quotas inside the consume transaction (the caller holds a
 * row lock on the balance, serializing concurrent consumes).
 * Per-user quota rows override default (userId=null) rows for the same
 * (featureId, serviceId, window).
 */
export async function evaluateQuotas(
  tx: Prisma.TransactionClient,
  input: {
    userId: string;
    serviceId?: string;
    balanceId: string;
    featureCode: string;
    featureId: string;
    unitsToAdd: number;
    creditsToAdd: number;
  },
  windowStartOf: WindowStart = getWindowStart,
): Promise<QuotaEvaluation> {
  const quotas = await tx.featureQuota.findMany({
    where: {
      isActive: true,
      OR: [{ featureId: input.featureId }, { featureId: null }],
      AND: [
        { OR: [{ serviceId: input.serviceId ?? null }, { serviceId: null }] },
        { OR: [{ userId: input.userId }, { userId: null }] },
      ],
    },
  });

  // Per-user overrides win over defaults within the same scope group
  const byScope = new Map<string, FeatureQuota>();
  for (const quota of quotas) {
    const key = `${quota.featureId ?? '-'}:${quota.serviceId ?? '-'}:${quota.window}`;
    const existing = byScope.get(key);
    if (!existing || (quota.userId && !existing.userId)) {
      byScope.set(key, quota);
    }
  }

  const result: QuotaEvaluation = { softCapCrossed: [] };

  for (const quota of byScope.values()) {
    const windowStart = await windowStartOf(tx, quota.window, input.balanceId);
    const aggregate = await tx.creditUsage.aggregate({
      where: {
        userId: input.userId,
        creditBalanceId: input.balanceId,
        // A hold is spending in progress: left out, a burst of gateway
        // calls would pass the quota the way it used to pass the balance.
        type: { in: ['consume', 'hold'] },
        createdAt: { gte: windowStart },
        ...(quota.featureId ? { featureCode: input.featureCode } : {}),
      },
      _sum: { amount: true, units: true },
    });
    const usedCredits = Math.abs(aggregate._sum.amount ?? 0);
    const usedUnits = Math.abs(aggregate._sum.units ?? 0);

    const projectedCredits = usedCredits + input.creditsToAdd;
    const projectedUnits = usedUnits + input.unitsToAdd;

    const creditsOver = quota.limitCredits != null && projectedCredits > quota.limitCredits;
    const unitsOver = quota.limitUnits != null && projectedUnits > quota.limitUnits;

    if ((creditsOver || unitsOver) && quota.overagePolicy === 'block') {
      result.hardCapHit = {
        quotaId: quota.id,
        window: quota.window,
        limitUnits: quota.limitUnits,
        limitCredits: quota.limitCredits,
        usedUnits,
        usedCredits,
      };
      return result;
    }

    // Soft-cap detection (crossing the threshold with this consume)
    const limit = quota.limitCredits ?? quota.limitUnits;
    if (limit != null && limit > 0) {
      const used = quota.limitCredits != null ? usedCredits : usedUnits;
      const projected = quota.limitCredits != null ? projectedCredits : projectedUnits;
      const threshold = (limit * quota.softCapPct) / 100;
      if (used < threshold && projected >= threshold) {
        result.softCapCrossed.push({
          quotaId: quota.id,
          window: quota.window,
          windowStart,
          softCapPct: quota.softCapPct,
          usagePct: Math.min(100, Math.round((projected / limit) * 100)),
          featureCode: quota.featureId ? input.featureCode : null,
        });
      }
    }
  }

  return result;
}
