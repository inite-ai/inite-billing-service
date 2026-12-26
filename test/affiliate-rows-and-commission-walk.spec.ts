import { Decimal } from '@prisma/client/runtime/library';
import { AffiliatesService } from '../src/affiliates/affiliates.service';

/**
 * The affiliate service as it behaves today, where no unit test looked: the
 * rows the API answers, how a commission walks up the chain past an inactive
 * or unqualified affiliate, the monthly-volume criterion, the downline cap,
 * and the refusals of a withdrawal. Written before the service was split into
 * parts, so the split can be held to it.
 */
const config = {
  get: (key: string) => (key === 'FRONTEND_URL' ? 'https://app.example' : undefined),
};
const at = new Date('2026-12-20T10:00:00Z');

const quiet = (service: AffiliatesService) => {
  const logger = (service as any).logger;
  return {
    log: jest.spyOn(logger, 'log').mockImplementation(() => undefined),
    warn: jest.spyOn(logger, 'warn').mockImplementation(() => undefined),
    debug: jest.spyOn(logger, 'debug').mockImplementation(() => undefined),
  };
};

describe('affiliate rows as the API answers them', () => {
  const affiliate = {
    id: 'aff-1',
    userId: 'u-1',
    referralCode: 'ABCD2345',
    status: 'active',
    commissionRate: new Decimal('0.5'),
    totalEarned: new Decimal('12.5'),
    totalPaid: new Decimal('2'),
    createdAt: at,
    serviceId: 's-1',
    parentAffiliateId: null,
  };

  it('an affiliate: amounts as strings, the referral link on the frontend address', async () => {
    const prisma: any = {
      affiliate: { findUnique: jest.fn().mockResolvedValueOnce(affiliate).mockResolvedValue(null) },
    };
    const service = new AffiliatesService(prisma, config as any, {} as any);

    expect(await service.getAffiliateByCode('ABCD2345')).toEqual({
      id: 'aff-1',
      userId: 'u-1',
      referralCode: 'ABCD2345',
      status: 'active',
      commissionRate: '0.5',
      totalEarned: '12.5',
      totalPaid: '2',
      referralUrl: 'https://app.example?ref=ABCD2345',
      createdAt: at,
    });
    expect(prisma.affiliate.findUnique).toHaveBeenCalledWith({
      where: { referralCode: 'ABCD2345' },
    });
    expect(await service.getAffiliateByCode('NOPE')).toBeNull();
  });

  it('by user: the account of that service, or the one without a service', async () => {
    const prisma: any = {
      affiliate: { findFirst: jest.fn().mockResolvedValueOnce(affiliate).mockResolvedValue(null) },
    };
    const service = new AffiliatesService(prisma, config as any, {} as any);

    expect((await service.getAffiliateByUserId('u-1', 's-1')).id).toBe('aff-1');
    expect(prisma.affiliate.findFirst).toHaveBeenLastCalledWith({
      where: { userId: 'u-1', serviceId: 's-1' },
    });
    await expect(service.getAffiliateByUserId('u-2')).rejects.toThrow(
      'Affiliate not found for user: u-2',
    );
    expect(prisma.affiliate.findFirst).toHaveBeenLastCalledWith({
      where: { userId: 'u-2', serviceId: null },
    });
  });

  it('referrals, commissions and payouts: newest first, absent values left out', async () => {
    const prisma: any = {
      referral: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'r-1',
            referredUserId: 'u-9',
            firstOrderPaid: true,
            firstOrderId: 'o-1',
            createdAt: at,
          },
          {
            id: 'r-2',
            referredUserId: 'u-8',
            firstOrderPaid: false,
            firstOrderId: null,
            createdAt: at,
          },
        ]),
      },
      affiliateCommission: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'c-1',
            orderId: 'o-1',
            amount: new Decimal('3'),
            commissionRate: new Decimal('0.15'),
            currency: 'USD',
            status: 'earned',
            earnedAt: at,
            createdAt: at,
            affiliateId: 'aff-1',
          },
          {
            id: 'c-2',
            orderId: 'o-2',
            amount: new Decimal('0.2'),
            commissionRate: new Decimal('0.01'),
            currency: 'USD',
            status: 'pending',
            earnedAt: null,
            createdAt: at,
          },
        ]),
      },
      affiliatePayout: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'p-1',
            periodStart: at,
            periodEnd: at,
            totalAmount: new Decimal('3'),
            currency: 'USD',
            status: 'pending',
            payoutDate: null,
            createdAt: at,
          },
        ]),
      },
    };
    const service = new AffiliatesService(prisma, config as any, {} as any);

    expect(await service.getReferrals('aff-1')).toEqual([
      {
        id: 'r-1',
        referredUserId: 'u-9',
        firstOrderPaid: true,
        firstOrderId: 'o-1',
        createdAt: at,
      },
      {
        id: 'r-2',
        referredUserId: 'u-8',
        firstOrderPaid: false,
        firstOrderId: undefined,
        createdAt: at,
      },
    ]);
    expect(prisma.referral.findMany).toHaveBeenCalledWith({
      where: { affiliateId: 'aff-1' },
      orderBy: { createdAt: 'desc' },
    });

    expect(await service.getCommissions('aff-1', 'earned')).toEqual([
      {
        id: 'c-1',
        orderId: 'o-1',
        amount: '3',
        commissionRate: '0.15',
        currency: 'USD',
        status: 'earned',
        earnedAt: at,
        createdAt: at,
      },
      {
        id: 'c-2',
        orderId: 'o-2',
        amount: '0.2',
        commissionRate: '0.01',
        currency: 'USD',
        status: 'pending',
        earnedAt: undefined,
        createdAt: at,
      },
    ]);
    expect(prisma.affiliateCommission.findMany).toHaveBeenLastCalledWith({
      where: { affiliateId: 'aff-1', status: 'earned' },
      orderBy: { createdAt: 'desc' },
    });
    await service.getCommissions('aff-1');
    expect(prisma.affiliateCommission.findMany.mock.calls[1][0].where).toEqual({
      affiliateId: 'aff-1',
    });

    expect(await service.getPayouts('aff-1')).toEqual([
      {
        id: 'p-1',
        periodStart: at,
        periodEnd: at,
        totalAmount: '3',
        currency: 'USD',
        status: 'pending',
        payoutDate: undefined,
        createdAt: at,
      },
    ]);
    expect(prisma.affiliatePayout.findMany).toHaveBeenCalledWith({
      where: { affiliateId: 'aff-1' },
      orderBy: { periodEnd: 'desc' },
    });
  });
});

describe('the commission walk up the chain', () => {
  /** A chain L1 → L2 → L3 above the buyer; `levels` are the service's referral levels. */
  const build = (over: {
    affiliates?: Record<string, any>;
    levels?: any[];
    counts?: { referrals?: number };
    monthlyVolume?: any;
    alreadyPaid?: boolean;
    referral?: any;
  }) => {
    const affiliates: Record<string, any> = {
      l1: {
        id: 'l1',
        userId: 'u-l1',
        status: 'active',
        commissionRate: 0.5,
        parentAffiliateId: 'l2',
      },
      l2: {
        id: 'l2',
        userId: 'u-l2',
        status: 'active',
        commissionRate: 0.5,
        parentAffiliateId: 'l3',
      },
      l3: {
        id: 'l3',
        userId: 'u-l3',
        status: 'active',
        commissionRate: 0.5,
        parentAffiliateId: null,
      },
      ...over.affiliates,
    };
    const db: any = {
      referral: {
        findFirst: jest
          .fn()
          .mockResolvedValue(
            over.referral === undefined ? { id: 'ref-1', affiliate: affiliates.l1 } : over.referral,
          ),
        updateMany: jest.fn().mockResolvedValue({ count: over.alreadyPaid ? 0 : 1 }),
        count: jest.fn().mockResolvedValue(over.counts?.referrals ?? 0),
      },
      referralLevel: { findMany: jest.fn().mockResolvedValue(over.levels ?? []) },
      affiliate: {
        findUnique: jest.fn(async ({ where }: any) => affiliates[where.id] ?? null),
      },
      affiliateCommission: {
        create: jest.fn().mockResolvedValue({}),
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: over.monthlyVolume ?? null } }),
      },
    };
    const service = new AffiliatesService(db, config as any, {} as any);
    const logs = quiet(service);
    return { service, db, logs };
  };
  const created = (db: any) =>
    db.affiliateCommission.create.mock.calls.map(([{ data }]: any) => ({
      affiliateId: data.affiliateId,
      level: data.level,
      amount: data.amount.toString(),
      commissionRate: data.commissionRate.toString(),
    }));

  it('no referral: nothing is read further or written', async () => {
    const { service, db } = build({ referral: null });

    await service.processMultiLevelCommissions('o-1', 'buyer', 20, 'USD', 's-1');

    expect(db.referral.findFirst).toHaveBeenCalledWith({
      where: { referredUserId: 'buyer', serviceId: 's-1' },
      include: { affiliate: true },
    });
    expect(db.referral.updateMany).not.toHaveBeenCalled();
    expect(db.affiliateCommission.create).not.toHaveBeenCalled();
  });

  it('a referral whose first order is already paid earns nothing again', async () => {
    const { service, db } = build({ alreadyPaid: true });

    await service.processMultiLevelCommissions('o-1', 'buyer', 20, 'USD', 's-1');

    expect(db.referral.updateMany).toHaveBeenCalledWith({
      where: { id: 'ref-1', firstOrderPaid: false },
      data: { firstOrderPaid: true, firstOrderId: 'o-1' },
    });
    expect(db.referralLevel.findMany).not.toHaveBeenCalled();
    expect(db.affiliateCommission.create).not.toHaveBeenCalled();
  });

  it("with no levels configured: one commission, at the referrer's own rate", async () => {
    const { service, db } = build({});

    await service.processMultiLevelCommissions('o-1', 'buyer', 20, 'USD');

    expect(db.referral.findFirst.mock.calls[0][0].where).toEqual({
      referredUserId: 'buyer',
      serviceId: null,
    });
    expect(db.referralLevel.findMany).not.toHaveBeenCalled();
    expect(db.affiliateCommission.create).toHaveBeenCalledTimes(1);
    expect(db.affiliateCommission.create).toHaveBeenCalledWith({
      data: {
        affiliateId: 'l1',
        referralId: 'ref-1',
        orderId: 'o-1',
        level: 1,
        amount: new Decimal('10'),
        commissionRate: new Decimal('0.5'),
        currency: 'USD',
        status: 'pending',
      },
    });
  });

  it('each qualified affiliate up the chain is paid at the rate of its level', async () => {
    const { service, db } = build({
      levels: [
        { level: 1, commissionRate: '0.15', qualificationCriteria: {} },
        { level: 2, commissionRate: '0.01', qualificationCriteria: null },
      ],
    });

    await service.processMultiLevelCommissions('o-1', 'buyer', 20, 'USD', 's-1');

    expect(db.referralLevel.findMany).toHaveBeenCalledWith({
      where: { serviceId: 's-1', isActive: true },
      orderBy: { level: 'asc' },
    });
    expect(created(db)).toEqual([
      { affiliateId: 'l1', level: 1, amount: '3', commissionRate: '0.15' },
      { affiliateId: 'l2', level: 2, amount: '0.2', commissionRate: '0.01' },
    ]);
  });

  it('an inactive affiliate is passed over and the level does not move', async () => {
    const { service, db } = build({
      affiliates: {
        l1: {
          id: 'l1',
          userId: 'u-l1',
          status: 'suspended',
          commissionRate: 0.5,
          parentAffiliateId: 'l2',
        },
      },
      levels: [
        { level: 1, commissionRate: '0.15', qualificationCriteria: {} },
        { level: 2, commissionRate: '0.01', qualificationCriteria: {} },
      ],
    });

    await service.processMultiLevelCommissions('o-1', 'buyer', 20, 'USD', 's-1');

    expect(created(db)).toEqual([
      { affiliateId: 'l2', level: 1, amount: '3', commissionRate: '0.15' },
      { affiliateId: 'l3', level: 2, amount: '0.2', commissionRate: '0.01' },
    ]);
  });

  it('an affiliate short of the criteria is passed over the same way', async () => {
    const { service, db } = build({
      counts: { referrals: 2 },
      levels: [
        { level: 1, commissionRate: '0.15', qualificationCriteria: { minDirectReferrals: 3 } },
      ],
    });

    await service.processMultiLevelCommissions('o-1', 'buyer', 20, 'USD', 's-1');

    // Nobody in the chain has three referrals: the walk ends at the root, unpaid.
    expect(db.referral.count).toHaveBeenCalledTimes(3);
    expect(db.referral.count).toHaveBeenCalledWith({ where: { affiliateId: 'l1' } });
    expect(created(db)).toEqual([]);
  });

  it('a rate of zero writes no commission and still uses up the level', async () => {
    const { service, db } = build({
      levels: [
        { level: 1, commissionRate: '0', qualificationCriteria: {} },
        { level: 2, commissionRate: '0.01', qualificationCriteria: {} },
      ],
    });

    await service.processMultiLevelCommissions('o-1', 'buyer', 20, 'USD', 's-1');

    expect(created(db)).toEqual([
      { affiliateId: 'l2', level: 2, amount: '0.2', commissionRate: '0.01' },
    ]);
  });

  it('a commission is rounded to four decimal places', async () => {
    const { service, db } = build({
      levels: [{ level: 1, commissionRate: '0.15', qualificationCriteria: {} }],
    });

    await service.processMultiLevelCommissions('o-1', 'buyer', 0.3333, 'USD', 's-1');

    expect(created(db)).toEqual([
      { affiliateId: 'l1', level: 1, amount: '0.05', commissionRate: '0.15' },
    ]);
  });

  it('minMonthlyVolume counts the commissions earned or paid in the last month', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-25T00:00:00Z'));
    const levels = [
      { level: 1, commissionRate: '0.15', qualificationCriteria: { minMonthlyVolume: 100 } },
    ];
    const enough = build({ levels, monthlyVolume: new Decimal('100') });
    await enough.service.processMultiLevelCommissions('o-1', 'buyer', 20, 'USD', 's-1');
    const short = build({ levels, monthlyVolume: new Decimal('99.99') });
    await short.service.processMultiLevelCommissions('o-1', 'buyer', 20, 'USD', 's-1');
    const none = build({ levels });
    await none.service.processMultiLevelCommissions('o-1', 'buyer', 20, 'USD', 's-1');
    jest.useRealTimers();

    expect(enough.db.affiliateCommission.aggregate).toHaveBeenCalledWith({
      where: {
        affiliateId: 'l1',
        status: { in: ['earned', 'paid'] },
        earnedAt: { gte: new Date('2026-11-25T00:00:00Z') },
      },
      _sum: { amount: true },
    });
    expect(created(enough.db)).toEqual([
      { affiliateId: 'l1', level: 1, amount: '3', commissionRate: '0.15' },
    ]);
    expect(created(short.db)).toEqual([]);
    expect(created(none.db)).toEqual([]);
  });
});

describe('the downline walk', () => {
  it('stops at ten thousand users and says the figures are cut short', async () => {
    const many = Array.from({ length: 10_000 }, (_, i) => ({ referredUserId: `u${i}` }));
    const prisma: any = {
      referral: { findMany: jest.fn().mockResolvedValue(many) },
      affiliate: { findMany: jest.fn().mockResolvedValue([{ id: 'aff-B' }]) },
    };
    const service = new AffiliatesService(prisma, config as any, {} as any);
    const { warn } = quiet(service);

    const ids = await (service as any).getDownlineUserIds('aff-A');

    expect(ids).toHaveLength(10_000);
    expect(prisma.referral.findMany).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'getDownlineUserIds(aff-A) hit the 10000-node cap; downline metrics truncated',
    );
  });
});

describe('balance and withdrawal refusals', () => {
  const buildTx = (over: {
    affiliate?: any;
    pendingPayout?: any;
    available?: any;
    settled?: any[];
  }) => {
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      affiliate: {
        findUnique: jest
          .fn()
          .mockResolvedValue(
            over.affiliate === undefined
              ? { id: 'aff-1', status: 'active', service: { metadata: { minWithdrawalAmount: 5 } } }
              : over.affiliate,
          ),
        update: jest.fn(),
      },
      affiliatePayout: {
        findFirst: jest.fn().mockResolvedValue(over.pendingPayout ?? null),
        create: jest.fn(),
      },
      affiliateCommission: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: over.available ?? null } }),
        findMany: jest.fn().mockResolvedValue(over.settled ?? []),
        updateMany: jest.fn(),
      },
    };
    const prisma: any = { $transaction: jest.fn(async (fn: any) => fn(tx)) };
    const service = new AffiliatesService(prisma, config as any, {} as any);
    quiet(service);
    return { service, tx };
  };
  const nothingWritten = (tx: any) => {
    expect(tx.affiliatePayout.create).not.toHaveBeenCalled();
    expect(tx.affiliateCommission.updateMany).not.toHaveBeenCalled();
    expect(tx.affiliate.update).not.toHaveBeenCalled();
  };

  it('the balance of an affiliate that does not exist is a 404', async () => {
    const prisma: any = { affiliate: { findUnique: jest.fn().mockResolvedValue(null) } };
    const service = new AffiliatesService(prisma, config as any, {} as any);

    await expect(service.getBalance('aff-x')).rejects.toThrow('Affiliate not found: aff-x');
    expect(prisma.affiliate.findUnique).toHaveBeenCalledWith({
      where: { id: 'aff-x' },
      include: { service: true },
    });
  });

  it.each([
    ['an unknown affiliate', { affiliate: null }, 'Affiliate not found: aff-1'],
    [
      'an affiliate that is not active',
      { affiliate: { id: 'aff-1', status: 'suspended', service: null } },
      'Affiliate account is not active',
    ],
    [
      'a withdrawal already in flight',
      { pendingPayout: { id: 'p-0' } },
      'You already have a pending withdrawal request',
    ],
    ['an empty balance', {}, 'Nothing to withdraw in EUR'],
    [
      'no settled commission small enough',
      {
        available: new Decimal('30'),
        settled: [{ id: 'c-1', amount: new Decimal('30'), earnedAt: at }],
      },
      'No settled EUR commissions are available to withdraw',
    ],
  ])('refuses %s and writes nothing', async (_name, over, message) => {
    const { service, tx } = buildTx(over as any);
    const amount = message.startsWith('No settled') ? 10 : undefined;

    await expect(service.requestWithdrawal('aff-1', amount, 'eur')).rejects.toThrow(message);

    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    nothingWritten(tx);
  });

  it('refuses more than is available, and less than the minimum', async () => {
    const over = buildTx({ available: new Decimal('12.5') });
    await expect(over.service.requestWithdrawal('aff-1', 20, 'USD')).rejects.toThrow(
      'Insufficient balance. Available: 12.50 USD',
    );
    nothingWritten(over.tx);

    const small = buildTx({
      available: new Decimal('12.5'),
      settled: [{ id: 'c-1', amount: new Decimal('3'), earnedAt: at }],
    });
    await expect(small.service.requestWithdrawal('aff-1', 4, 'USD')).rejects.toThrow(
      'Minimum withdrawal amount is 5',
    );
    nothingWritten(small.tx);
  });

  it('the minimum is ten when the service names none', async () => {
    const { service, tx } = buildTx({
      affiliate: { id: 'aff-1', status: 'active', service: null },
      available: new Decimal('9'),
      settled: [{ id: 'c-1', amount: new Decimal('9'), earnedAt: at }],
    });

    await expect(service.requestWithdrawal('aff-1')).rejects.toThrow(
      'Minimum withdrawal amount is 10',
    );
    expect(tx.affiliateCommission.aggregate.mock.calls[0][0].where.currency).toBe('USD');
    nothingWritten(tx);
  });
});
