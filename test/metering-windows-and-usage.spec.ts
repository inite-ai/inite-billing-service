import { Prisma } from '@prisma/client';
import { MeteringService } from '../src/credits/metering.service';

/**
 * Where a quota's window starts and how usage is summed, as they behave
 * today. Written before the service was split into parts, so the split can
 * be held to it.
 */
describe('metering: quota windows', () => {
  const build = (tx: any = {}) => ({
    service: new MeteringService({} as any, { client: null } as any, {} as any),
    tx,
  });

  afterEach(() => jest.useRealTimers());

  it('day, week (from Monday) and month start at midnight UTC', async () => {
    // A Sunday: the week it belongs to began on Monday the 21st.
    jest.useFakeTimers().setSystemTime(new Date('2026-12-27T15:30:00Z'));
    const { service, tx } = build();

    expect(await service.getWindowStart(tx, 'day', 'b1')).toEqual(new Date('2026-12-27T00:00:00Z'));
    expect(await service.getWindowStart(tx, 'week', 'b1')).toEqual(
      new Date('2026-12-21T00:00:00Z'),
    );
    expect(await service.getWindowStart(tx, 'month', 'b1')).toEqual(
      new Date('2026-12-01T00:00:00Z'),
    );

    // A Wednesday.
    jest.setSystemTime(new Date('2026-12-23T00:00:01Z'));
    expect(await service.getWindowStart(tx, 'week', 'b1')).toEqual(
      new Date('2026-12-21T00:00:00Z'),
    );
  });

  it('a billing period starts at the last reset or grant of the balance', async () => {
    const at = new Date('2026-12-05T08:00:00Z');
    const tx = {
      creditUsage: { findFirst: jest.fn().mockResolvedValue({ createdAt: at }) },
      creditBalance: { findUnique: jest.fn() },
    };
    const { service } = build();

    expect(await service.getWindowStart(tx as any, 'billing_period', 'b1')).toBe(at);
    expect(tx.creditUsage.findFirst).toHaveBeenCalledWith({
      where: { creditBalanceId: 'b1', type: { in: ['reset', 'grant'] } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    expect(tx.creditBalance.findUnique).not.toHaveBeenCalled();
  });

  it('with no reset or grant, at the creation of the balance, or at the epoch', async () => {
    const created = new Date('2026-11-01T00:00:00Z');
    const tx = {
      creditUsage: { findFirst: jest.fn().mockResolvedValue(null) },
      creditBalance: {
        findUnique: jest.fn().mockResolvedValueOnce({ createdAt: created }).mockResolvedValue(null),
      },
    };
    const { service } = build();

    expect(await service.getWindowStart(tx as any, 'billing_period', 'b1')).toBe(created);
    expect(tx.creditBalance.findUnique).toHaveBeenCalledWith({
      where: { id: 'b1' },
      select: { createdAt: true },
    });
    expect(await service.getWindowStart(tx as any, 'billing_period', 'b1')).toEqual(new Date(0));
  });

  it('refuses a window it does not know', async () => {
    const { service, tx } = build();
    await expect(service.getWindowStart(tx, 'year', 'b1')).rejects.toThrow(
      'Unknown quota window: year',
    );
  });

  it('evaluating quotas asks the service itself where each window starts', async () => {
    const tx = {
      featureQuota: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'q1',
            featureId: 'f1',
            serviceId: null,
            userId: null,
            window: 'day',
            limitCredits: 100,
            limitUnits: null,
            softCapPct: 80,
            overagePolicy: 'block',
          },
        ]),
      },
      creditUsage: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: -70, units: 0 } }),
      },
    };
    const { service } = build();
    const start = new Date('2026-12-01T00:00:00Z');
    const windowStart = jest.spyOn(service, 'getWindowStart').mockResolvedValue(start);

    const result = await service.evaluateQuotas(tx as any, {
      userId: 'u1',
      balanceId: 'b1',
      featureCode: 'ai.chat',
      featureId: 'f1',
      unitsToAdd: 1,
      creditsToAdd: 15,
    });

    expect(windowStart).toHaveBeenCalledWith(tx, 'day', 'b1');
    expect(tx.creditUsage.aggregate.mock.calls[0][0].where.createdAt).toEqual({ gte: start });
    expect(result).toEqual({
      softCapCrossed: [
        {
          quotaId: 'q1',
          window: 'day',
          windowStart: start,
          softCapPct: 80,
          usagePct: 85,
          featureCode: 'ai.chat',
        },
      ],
    });
  });
});

describe('metering: usage reports', () => {
  const sqlOf = (call: any[]) => {
    const query = call[0] as Prisma.Sql;
    return { text: query.text.replace(/\s+/g, ' ').trim(), values: query.values };
  };

  it('by day: one raw query, sums as numbers', async () => {
    const from = new Date('2026-12-01T00:00:00Z');
    const to = new Date('2026-12-25T00:00:00Z');
    const bucket = new Date('2026-12-02T00:00:00Z');
    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([
        {
          bucket,
          feature_code: 'ai.chat',
          total_credits: 120n,
          total_units: 4000n,
          event_count: 7n,
        },
        { bucket, feature_code: null, total_credits: 5n, total_units: 0n, event_count: 1n },
      ]),
    };
    const service = new MeteringService(prisma as any, { client: null } as any, {} as any);

    const rows = await service.getUsageBreakdown({
      userId: 'u1',
      featureCode: 'ai.chat',
      from,
      to,
      groupBy: 'day',
    });

    expect(rows).toEqual([
      { bucket, featureCode: 'ai.chat', totalCredits: 120, totalUnits: 4000, eventCount: 7 },
      { bucket, featureCode: null, totalCredits: 5, totalUnits: 0, eventCount: 1 },
    ]);
    const { text, values } = sqlOf(prisma.$queryRaw.mock.calls[0]);
    expect(text).toBe(
      "SELECT date_trunc('day', cu.created_at) AS bucket, cu.feature_code, " +
        'SUM(ABS(cu.amount))::bigint AS total_credits, ' +
        'COALESCE(SUM(cu.units), 0)::bigint AS total_units, COUNT(*)::bigint AS event_count ' +
        "FROM billing.credit_usages cu WHERE cu.type = 'consume' " +
        'AND cu.created_at >= $1 AND cu.created_at <= $2 ' +
        'AND cu.user_id = $3 AND cu.feature_code = $4 GROUP BY 1, 2 ORDER BY 1 ASC',
    );
    expect(values).toEqual([from, to, 'u1', 'ai.chat']);
  });

  it('by day without filters: only the dates are bound', async () => {
    const prisma = { $queryRaw: jest.fn().mockResolvedValue([]) };
    const service = new MeteringService(prisma as any, { client: null } as any, {} as any);
    jest.useFakeTimers().setSystemTime(new Date('2026-12-25T00:00:00Z'));

    await service.getUsageBreakdown({ groupBy: 'day' });
    jest.useRealTimers();

    const { text, values } = sqlOf(prisma.$queryRaw.mock.calls[0]);
    expect(text).not.toContain('cu.user_id');
    expect(text).not.toContain('cu.feature_code =');
    // Thirty days back by default.
    expect(values).toEqual([new Date('2026-11-25T00:00:00Z'), new Date('2026-12-25T00:00:00Z')]);
  });

  it('by feature: named, unmetered usage as one row, largest first', async () => {
    const from = new Date('2026-12-01T00:00:00Z');
    const to = new Date('2026-12-25T00:00:00Z');
    const prisma = {
      creditUsage: {
        groupBy: jest.fn().mockResolvedValue([
          { featureCode: null, _sum: { amount: -10, units: null }, _count: { _all: 2 } },
          { featureCode: 'ai.chat', _sum: { amount: -300, units: 9000 }, _count: { _all: 12 } },
          { featureCode: 'gone', _sum: { amount: -50, units: 5 }, _count: { _all: 1 } },
        ]),
      },
      meteredFeature: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ code: 'ai.chat', name: 'AI Chat', unit: 'tokens' }]),
      },
    };
    const service = new MeteringService(prisma as any, { client: null } as any, {} as any);

    const rows = await service.getUsageBreakdown({
      userId: 'u1',
      serviceId: 's1',
      featureCode: 'ai.chat',
      from,
      to,
    });

    expect(prisma.creditUsage.groupBy).toHaveBeenCalledWith({
      by: ['featureCode'],
      where: {
        type: 'consume',
        createdAt: { gte: from, lte: to },
        userId: 'u1',
        featureCode: 'ai.chat',
        creditBalance: { serviceId: 's1' },
      },
      _sum: { amount: true, units: true },
      _count: { _all: true },
    });
    expect(prisma.meteredFeature.findMany).toHaveBeenCalledWith({
      where: { code: { in: ['ai.chat', 'gone'] } },
      select: { code: true, name: true, unit: true },
    });
    expect(rows).toEqual([
      {
        featureCode: 'ai.chat',
        featureName: 'AI Chat',
        unit: 'tokens',
        totalCredits: 300,
        totalUnits: 9000,
        eventCount: 12,
      },
      {
        featureCode: 'gone',
        featureName: 'gone',
        unit: null,
        totalCredits: 50,
        totalUnits: 5,
        eventCount: 1,
      },
      {
        featureCode: null,
        featureName: 'Unmetered',
        unit: null,
        totalCredits: 10,
        totalUnits: 0,
        eventCount: 2,
      },
    ]);
  });

  it('by feature with nothing metered: the feature names are not read', async () => {
    const prisma = {
      creditUsage: { groupBy: jest.fn().mockResolvedValue([]) },
      meteredFeature: { findMany: jest.fn() },
    };
    const service = new MeteringService(prisma as any, { client: null } as any, {} as any);

    expect(await service.getUsageBreakdown({})).toEqual([]);
    expect(prisma.meteredFeature.findMany).not.toHaveBeenCalled();
    expect(prisma.creditUsage.groupBy.mock.calls[0][0].where).toEqual({
      type: 'consume',
      createdAt: { gte: expect.any(Date), lte: expect.any(Date) },
    });
  });

  it('by actor: one raw query scoped to the user and the service', async () => {
    const from = new Date('2026-12-01T00:00:00Z');
    const to = new Date('2026-12-25T00:00:00Z');
    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([
        { actor: 'person-1', total_credits: 40n, total_units: 4n, event_count: 2n },
        { actor: null, total_credits: 3n, total_units: 0n, event_count: 1n },
      ]),
    };
    const service = new MeteringService(prisma as any, { client: null } as any, {} as any);

    const rows = await service.getUsageByActor({
      userId: 'org-1',
      featureCode: 'ai.chat',
      from,
      to,
    });

    expect(rows).toEqual([
      { actorUserId: 'person-1', totalCredits: 40, totalUnits: 4, eventCount: 2 },
      { actorUserId: null, totalCredits: 3, totalUnits: 0, eventCount: 1 },
    ]);
    const { text, values } = sqlOf(prisma.$queryRaw.mock.calls[0]);
    expect(text).toBe(
      "SELECT cu.metadata->>'actorUserId' AS actor, SUM(ABS(cu.amount))::bigint AS total_credits, " +
        'COALESCE(SUM(cu.units), 0)::bigint AS total_units, COUNT(*)::bigint AS event_count ' +
        'FROM billing.credit_usages cu ' +
        'JOIN billing.credit_balances cb ON cb.id = cu.credit_balance_id ' +
        "WHERE cu.type = 'consume' AND cu.user_id = $1 " +
        'AND cb.service_id IS NOT DISTINCT FROM $2::uuid ' +
        'AND cu.created_at >= $3 AND cu.created_at <= $4 ' +
        'AND cu.feature_code = $5 GROUP BY 1 ORDER BY 2 DESC',
    );
    expect(values).toEqual(['org-1', null, from, to, 'ai.chat']);
  });
});
