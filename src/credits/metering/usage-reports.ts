import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';

/**
 * Settled metered usage, summed for the admin and account pages: by feature
 * or day, and by the person behind each call. Queries only.
 */

export async function getUsageBreakdown(
  prisma: PrismaService,
  params: {
    userId?: string;
    serviceId?: string;
    featureCode?: string;
    from?: Date;
    to?: Date;
    groupBy?: 'feature' | 'day' | 'service';
  },
) {
  const from = params.from ?? new Date(Date.now() - 30 * 86_400_000);
  const to = params.to ?? new Date();
  const groupBy = params.groupBy ?? 'feature';

  if (groupBy === 'day') {
    const rows = await prisma.$queryRaw<
      Array<{
        bucket: Date;
        feature_code: string | null;
        total_credits: bigint;
        total_units: bigint;
        event_count: bigint;
      }>
    >(Prisma.sql`
      SELECT date_trunc('day', cu.created_at) AS bucket,
             cu.feature_code,
             SUM(ABS(cu.amount))::bigint AS total_credits,
             COALESCE(SUM(cu.units), 0)::bigint AS total_units,
             COUNT(*)::bigint AS event_count
      FROM billing.credit_usages cu
      WHERE cu.type = 'consume'
        AND cu.created_at >= ${from} AND cu.created_at <= ${to}
        ${params.userId ? Prisma.sql`AND cu.user_id = ${params.userId}` : Prisma.empty}
        ${params.featureCode ? Prisma.sql`AND cu.feature_code = ${params.featureCode}` : Prisma.empty}
      GROUP BY 1, 2
      ORDER BY 1 ASC
    `);
    return rows.map((row) => ({
      bucket: row.bucket,
      featureCode: row.feature_code,
      totalCredits: Number(row.total_credits),
      totalUnits: Number(row.total_units),
      eventCount: Number(row.event_count),
    }));
  }

  const grouped = await prisma.creditUsage.groupBy({
    by: ['featureCode'],
    where: {
      type: 'consume',
      createdAt: { gte: from, lte: to },
      ...(params.userId ? { userId: params.userId } : {}),
      ...(params.featureCode ? { featureCode: params.featureCode } : {}),
      ...(params.serviceId ? { creditBalance: { serviceId: params.serviceId } } : {}),
    },
    _sum: { amount: true, units: true },
    _count: { _all: true },
  });

  const featureCodes = grouped.map((g) => g.featureCode).filter(Boolean) as string[];
  const features = featureCodes.length
    ? await prisma.meteredFeature.findMany({
        where: { code: { in: featureCodes } },
        select: { code: true, name: true, unit: true },
      })
    : [];
  const featureMap = new Map(features.map((f) => [f.code, f]));

  return grouped
    .map((g) => ({
      featureCode: g.featureCode,
      featureName: g.featureCode
        ? (featureMap.get(g.featureCode)?.name ?? g.featureCode)
        : 'Unmetered',
      unit: g.featureCode ? (featureMap.get(g.featureCode)?.unit ?? null) : null,
      totalCredits: Math.abs(g._sum.amount ?? 0),
      totalUnits: Math.abs(g._sum.units ?? 0),
      eventCount: g._count._all,
    }))
    .sort((a, b) => b.totalCredits - a.totalCredits);
}

/**
 * Settled usage by who did it: `metadata.actorUserId`, which a service
 * charging an organisation's credits records for the person behind each
 * call. Usage with no actor is one row with `actorUserId: null`.
 */
export async function getUsageByActor(
  prisma: PrismaService,
  params: {
    userId: string;
    serviceId?: string;
    featureCode?: string;
    from?: Date;
    to?: Date;
  },
) {
  const from = params.from ?? new Date(Date.now() - 30 * 86_400_000);
  const to = params.to ?? new Date();
  const rows = await prisma.$queryRaw<
    Array<{
      actor: string | null;
      total_credits: bigint;
      total_units: bigint;
      event_count: bigint;
    }>
  >(Prisma.sql`
    SELECT cu.metadata->>'actorUserId' AS actor,
           SUM(ABS(cu.amount))::bigint AS total_credits,
           COALESCE(SUM(cu.units), 0)::bigint AS total_units,
           COUNT(*)::bigint AS event_count
    FROM billing.credit_usages cu
    JOIN billing.credit_balances cb ON cb.id = cu.credit_balance_id
    WHERE cu.type = 'consume'
      AND cu.user_id = ${params.userId}
      AND cb.service_id IS NOT DISTINCT FROM ${params.serviceId ?? null}::uuid
      AND cu.created_at >= ${from} AND cu.created_at <= ${to}
      ${params.featureCode ? Prisma.sql`AND cu.feature_code = ${params.featureCode}` : Prisma.empty}
    GROUP BY 1
    ORDER BY 2 DESC
  `);
  return rows.map((row) => ({
    actorUserId: row.actor,
    totalCredits: Number(row.total_credits),
    totalUnits: Number(row.total_units),
    eventCount: Number(row.event_count),
  }));
}
