import 'reflect-metadata';
import { Decimal } from '@prisma/client/runtime/library';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AffiliatesService } from '../src/affiliates/affiliates.service';
import { CommissionSettlementScheduler } from '../src/affiliates/commission-settlement.scheduler';
import {
  commissionFor,
  criterionAmount,
  minWithdrawalOf,
  requestedAmount,
} from '../src/affiliates/affiliate-money';
import { RequestWithdrawalDto } from '../src/affiliates/dto/request-withdrawal.dto';
import { parseDecimalAmount } from '../src/common/money';
import {
  handleAffiliateCommission,
  voidAffiliateCommissions,
} from '../src/payment-orchestrator/order-commissions';

/**
 * Affiliate money is decimal from the order to the row that is written.
 *
 * Until this file the basis of a commission went through `Number()`, the
 * commission through `.toNumber()`, a monthly volume through `Number()`, and
 * the minimum withdrawal came from a metadata key while the column made for
 * it was never read. The values below are ones binary floats get wrong: sums
 * of tenths, a product that lands on a half, and amounts of nineteen digits
 * (the column holds fifteen before the point and four after; a double holds
 * about sixteen in all, so past 2^53 ten-thousandths it drops the last ones).
 */
const config = {
  get: (key: string) => (key === 'FRONTEND_URL' ? 'https://app.example' : undefined),
};
const at = new Date('2026-12-20T10:00:00Z');

const quiet = (service: AffiliatesService) => {
  const logger = (service as any).logger;
  jest.spyOn(logger, 'log').mockImplementation(() => undefined);
  jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  jest.spyOn(logger, 'debug').mockImplementation(() => undefined);
};

/** A chain l1 -> l2 -> l3 and whatever commissions the engine writes for it. */
const chain = (over: { levels?: any[]; monthlyVolume?: any; l1Rate?: any }) => {
  const affiliates: Record<string, any> = {
    l1: {
      id: 'l1',
      userId: 'u-l1',
      status: 'active',
      commissionRate: over.l1Rate ?? new Decimal('0.5'),
      parentAffiliateId: 'l2',
    },
    l2: {
      id: 'l2',
      userId: 'u-l2',
      status: 'active',
      commissionRate: new Decimal('0.5'),
      parentAffiliateId: 'l3',
    },
    l3: {
      id: 'l3',
      userId: 'u-l3',
      status: 'active',
      commissionRate: new Decimal('0.5'),
      parentAffiliateId: null,
    },
  };
  const db: any = {
    referral: {
      findFirst: jest.fn().mockResolvedValue({ id: 'ref-1', affiliate: affiliates.l1 }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(0),
    },
    referralLevel: { findMany: jest.fn().mockResolvedValue(over.levels ?? []) },
    affiliate: { findUnique: jest.fn(async ({ where }: any) => affiliates[where.id] ?? null) },
    affiliateCommission: {
      create: jest.fn().mockResolvedValue({}),
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: over.monthlyVolume ?? null } }),
    },
  };
  const service = new AffiliatesService(db, config as any, {} as any);
  quiet(service);
  const written = () => db.affiliateCommission.create.mock.calls.map(([{ data }]: any) => data);
  return { service, db, written };
};

const level = (n: number, rate: string, qualificationCriteria: any = {}) => ({
  level: n,
  commissionRate: new Decimal(rate),
  qualificationCriteria,
});

describe('a commission is computed in decimal', () => {
  it('19.99 at 0.15 is 2.9985, written as a Decimal with the rate it was computed at', async () => {
    const { service, written } = chain({ levels: [level(1, '0.15')] });

    await service.processMultiLevelCommissions('o-1', 'buyer', new Decimal('19.99'), 'USD', 's-1');

    const [row] = written();
    expect(row.amount).toBeInstanceOf(Decimal);
    expect(row.amount.toString()).toBe('2.9985');
    expect(row.commissionRate).toBeInstanceOf(Decimal);
    expect(row.commissionRate.toString()).toBe('0.15');
  });

  it.each([
    // 1.005 x 0.01 = 0.01005: in binary 0.010049999999999998, which rounds down.
    ['1.005', '0.01', '0.0101'],
    ['0.015', '0.15', '0.0023'],
    ['0.3333', '0.15', '0.05'],
    // Below the half: down.
    ['1.0049', '0.01', '0.01'],
  ])('%s at %s rounds half away from zero to %s', async (basis, rate, expected) => {
    expect(commissionFor(basis, rate).toString()).toBe(expected);

    const { service, written } = chain({ levels: [level(1, rate)] });
    await service.processMultiLevelCommissions('o-1', 'buyer', basis, 'USD', 's-1');
    expect(written()[0].amount.toString()).toBe(expected);
  });

  it('a number is read by its decimal text, so today`s callers get the same commission', async () => {
    const { service, written } = chain({ levels: [level(1, '0.15'), level(2, '0.01')] });

    await service.processMultiLevelCommissions('o-1', 'buyer', 20, 'USD', 's-1');

    expect(written().map((row: any) => row.amount.toString())).toEqual(['3', '0.2']);
  });

  it('an amount with more digits than a double holds keeps every one', async () => {
    const { service, written } = chain({ levels: [level(1, '0.15')] });

    await service.processMultiLevelCommissions(
      'o-1',
      'buyer',
      new Decimal('900719925474099.3001'),
      'USD',
      's-1',
    );

    // 900719925474099.3001 x 0.15 = 135107988821114.895015
    expect(written()[0].amount.toString()).toBe('135107988821114.895');
  });

  it('the orchestrator hands the order`s amount on without turning it into a number', async () => {
    const { service, written } = chain({ levels: [level(1, '0.15')] });
    const order = {
      id: 'o-1',
      userId: 'buyer',
      amount: new Decimal('900719925474099.3001'),
      currency: 'USD',
      price: { product: { serviceId: 's-1' } },
    };

    await handleAffiliateCommission({ affiliates: service } as any, order, undefined);

    expect(written()[0].amount.toString()).toBe('135107988821114.895');
    expect(written()[0].orderId).toBe('o-1');
  });

  it('every level is rounded on its own from the whole basis, and the levels add up exactly', async () => {
    const { service, written } = chain({
      levels: [level(1, '0.15'), level(2, '0.01'), level(3, '0.0333')],
    });

    await service.processMultiLevelCommissions('o-1', 'buyer', new Decimal('19.99'), 'USD', 's-1');

    const amounts = written().map((row: any) => row.amount);
    // 2.9985, 0.1999, and 0.665667 rounded to 0.6657.
    expect(amounts.map(String)).toEqual(['2.9985', '0.1999', '0.6657']);
    expect(written().map((row: any) => row.level)).toEqual([1, 2, 3]);
    const total = amounts.reduce((sum: Decimal, a: Decimal) => sum.plus(a), new Decimal(0));
    expect(total.toString()).toBe('3.8641');
  });

  it('with no levels configured the affiliate`s own rate is used, as a decimal', async () => {
    const { service, written } = chain({ l1Rate: new Decimal('0.3333') });

    await service.processMultiLevelCommissions('o-1', 'buyer', new Decimal('0.1'), 'USD');

    expect(written()).toHaveLength(1);
    expect(written()[0].amount.toString()).toBe('0.0333');
    expect(written()[0].commissionRate.toString()).toBe('0.3333');
  });

  it.each([[null], [undefined], [new Decimal(0)], [Number.NaN]])(
    'a basis of %s writes no commission',
    async (basis) => {
      const { service, written } = chain({ levels: [level(1, '0.15')] });
      await service.processMultiLevelCommissions('o-1', 'buyer', basis as any, 'USD', 's-1');
      expect(written()).toEqual([]);
    },
  );
});

describe('the monthly volume is compared in decimal', () => {
  const qualifies = async (monthlyVolume: any, minMonthlyVolume: any) => {
    const { service, written } = chain({
      monthlyVolume,
      levels: [level(1, '0.15', { minMonthlyVolume })],
    });
    await service.processMultiLevelCommissions('o-1', 'buyer', 20, 'USD', 's-1');
    return written().length > 0;
  };

  it('0.1 + 0.2 meets a threshold of 0.3', async () => {
    const volume = new Decimal('0.1').plus('0.2');
    expect(await qualifies(volume, 0.3)).toBe(true);
    expect(await qualifies(volume, '0.3')).toBe(true);
  });

  it('one ten-thousandth short does not', async () => {
    expect(await qualifies(new Decimal('0.3'), '0.3001')).toBe(false);
    expect(await qualifies(new Decimal('99.9999'), 100)).toBe(false);
    expect(await qualifies(new Decimal('100'), 100)).toBe(true);
  });

  it('a volume a double cannot hold, short of the threshold, is short', async () => {
    // As doubles both are 900719925474099.25, and the affiliate qualified.
    expect(await qualifies(new Decimal('900719925474099.2999'), '900719925474099.3')).toBe(false);
    expect(await qualifies(new Decimal('900719925474099.3'), '900719925474099.3')).toBe(true);
  });

  it('no volume at all is zero', async () => {
    expect(await qualifies(null, 1)).toBe(false);
  });

  it('a threshold that is not a number is not applied, as before', async () => {
    expect(criterionAmount('a lot')).toBeNull();
    expect(criterionAmount(Number.POSITIVE_INFINITY)).toBeNull();
    expect(criterionAmount(true)).toBeNull();
    expect(criterionAmount('100.5')?.toString()).toBe('100.5');
    expect(await qualifies(new Decimal('1'), 'a lot')).toBe(true);
  });
});

describe('a withdrawal is compared with the balance in decimal', () => {
  const commission = (id: string, amount: string) => ({
    id,
    amount: new Decimal(amount),
    earnedAt: at,
    currency: 'USD',
  });
  const build = (over: { service?: any; settled: any[] }) => {
    const available = over.settled.reduce(
      (sum: Decimal, c: any) => sum.plus(c.amount),
      new Decimal(0),
    );
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      affiliate: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'aff-1',
          status: 'active',
          totalEarned: available,
          totalPaid: new Decimal(0),
          service: over.service === undefined ? { minWithdrawalAmount: null } : over.service,
        }),
        update: jest.fn(),
      },
      affiliatePayout: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }: any) => ({ id: 'p-1', createdAt: at, ...data })),
      },
      affiliateCommission: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: available } }),
        findMany: jest.fn().mockResolvedValue(over.settled),
        updateMany: jest.fn(),
        groupBy: jest
          .fn()
          .mockResolvedValue([{ currency: 'USD', status: 'earned', _sum: { amount: available } }]),
      },
    };
    const prisma: any = {
      $transaction: jest.fn(async (fn: any) => fn(tx)),
      affiliate: tx.affiliate,
      affiliateCommission: tx.affiliateCommission,
    };
    const service = new AffiliatesService(prisma, config as any, {} as any);
    quiet(service);
    return { service, tx };
  };
  const nothingWritten = (tx: any) => {
    expect(tx.affiliatePayout.create).not.toHaveBeenCalled();
    expect(tx.affiliateCommission.updateMany).not.toHaveBeenCalled();
    expect(tx.affiliate.update).not.toHaveBeenCalled();
  };
  const noMinimum = { minWithdrawalAmount: new Decimal(0) };

  it.each([['0.3'], [0.3]])(
    'the exact balance (0.1 + 0.2, asked for as %p) is paid out whole',
    async (amount) => {
      const { service, tx } = build({
        service: noMinimum,
        settled: [commission('c-1', '0.1'), commission('c-2', '0.2')],
      });

      const payout = await service.requestWithdrawal('aff-1', amount, 'USD');

      expect(payout.totalAmount).toBe('0.3');
      expect(tx.affiliatePayout.create.mock.calls[0][0].data.totalAmount.toString()).toBe('0.3');
      expect(tx.affiliateCommission.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['c-1', 'c-2'] } },
        data: { payoutId: 'p-1', status: 'paid' },
      });
      expect(tx.affiliate.update.mock.calls[0][0].data.totalPaid.increment.toString()).toBe('0.3');
    },
  );

  it('one ten-thousandth above the balance is refused', async () => {
    const { service, tx } = build({
      service: noMinimum,
      settled: [commission('c-1', '0.1'), commission('c-2', '0.2')],
    });

    await expect(service.requestWithdrawal('aff-1', '0.3001', 'USD')).rejects.toThrow(
      'Insufficient balance. Available: 0.30 USD',
    );
    nothingWritten(tx);
  });

  it('with more digits than a double holds, the exact balance passes and one ten-thousandth more does not', async () => {
    const settled = [commission('c-1', '900719925474099.3001')];

    const over = build({ service: noMinimum, settled });
    await expect(
      over.service.requestWithdrawal('aff-1', '900719925474099.3002', 'USD'),
    ).rejects.toThrow(/Insufficient balance/);
    nothingWritten(over.tx);

    const exact = build({ service: noMinimum, settled });
    const payout = await exact.service.requestWithdrawal('aff-1', '900719925474099.3001', 'USD');
    expect(payout.totalAmount).toBe('900719925474099.3001');
  });

  it.each([
    ['not a number', Number.NaN, 'amount must be a decimal number'],
    ['infinite', Number.POSITIVE_INFINITY, 'amount must be a decimal number'],
    ['text', 'all of it', 'amount must be a decimal number'],
    ['finer than the ledger stores', '0.30001', 'amount must have at most 4 decimal places'],
    ['zero', '0', 'Nothing to withdraw in USD'],
    ['negative', '-1', 'Nothing to withdraw in USD'],
  ])('an amount that is %s is refused and nothing is written', async (_name, amount, message) => {
    const { service, tx } = build({ service: noMinimum, settled: [commission('c-1', '5')] });

    await expect(service.requestWithdrawal('aff-1', amount, 'USD')).rejects.toThrow(message);
    nothingWritten(tx);
  });

  it('refusals of an amount are 400s', () => {
    expect(() => requestedAmount('x')).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => requestedAmount('1.00001')).toThrow(expect.objectContaining({ status: 400 }));
    expect(requestedAmount('1.0000').toString()).toBe('1');
  });
});

describe('the minimum withdrawal comes from the column', () => {
  it.each([
    ['the column when it is set', { minWithdrawalAmount: new Decimal('25') }, '25'],
    [
      'the column over a metadata value',
      { minWithdrawalAmount: new Decimal('25'), metadata: { minWithdrawalAmount: 5 } },
      '25',
    ],
    [
      'a column of zero over a metadata value: no minimum',
      { minWithdrawalAmount: new Decimal('0'), metadata: { minWithdrawalAmount: 5 } },
      '0',
    ],
    [
      'the metadata value while the column is null (existing rows)',
      { minWithdrawalAmount: null, metadata: { minWithdrawalAmount: 5 } },
      '5',
    ],
    [
      'a metadata value written as text',
      { minWithdrawalAmount: null, metadata: { minWithdrawalAmount: '7.5' } },
      '7.5',
    ],
    ['10 with neither', { minWithdrawalAmount: null, metadata: {} }, '10'],
    ['10 with a null metadata', { minWithdrawalAmount: null, metadata: null }, '10'],
    ['10 for an affiliate of no service', null, '10'],
  ])('%s', (_name, service, expected) => {
    expect(minWithdrawalOf(service as any).toString()).toBe(expected);
  });

  const build = (service: any, amounts: string[]) => {
    const settled = amounts.map((amount, i) => ({
      id: `c-${i + 1}`,
      amount: new Decimal(amount),
      earnedAt: at,
      currency: 'USD',
    }));
    const available = settled.reduce((sum, c) => sum.plus(c.amount), new Decimal(0));
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      affiliate: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'aff-1',
          status: 'active',
          totalEarned: available,
          totalPaid: new Decimal(0),
          service,
        }),
        update: jest.fn(),
      },
      affiliatePayout: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }: any) => ({ id: 'p-1', createdAt: at, ...data })),
      },
      affiliateCommission: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: available } }),
        findMany: jest.fn().mockResolvedValue(settled),
        updateMany: jest.fn(),
        groupBy: jest
          .fn()
          .mockResolvedValue([{ currency: 'USD', status: 'earned', _sum: { amount: available } }]),
      },
    };
    const prisma: any = {
      $transaction: jest.fn(async (fn: any) => fn(tx)),
      affiliate: tx.affiliate,
      affiliateCommission: tx.affiliateCommission,
    };
    const affiliates = new AffiliatesService(prisma, config as any, {} as any);
    quiet(affiliates);
    return { affiliates, tx };
  };

  it('a row with the column at 25 and a metadata value of 5 refuses 20', async () => {
    const { affiliates, tx } = build(
      { minWithdrawalAmount: new Decimal('25'), metadata: { minWithdrawalAmount: 5 } },
      ['20'],
    );

    await expect(affiliates.requestWithdrawal('aff-1', undefined, 'USD')).rejects.toThrow(
      'Minimum withdrawal amount is 25',
    );
    expect(tx.affiliatePayout.create).not.toHaveBeenCalled();
    expect(tx.affiliate.update).not.toHaveBeenCalled();

    expect(await affiliates.getBalance('aff-1')).toMatchObject({
      minWithdrawalAmount: '25',
      canWithdraw: false,
      available: '20.0000',
    });
  });

  it('exactly the minimum passes, one ten-thousandth under does not', async () => {
    const service = { minWithdrawalAmount: new Decimal('0.3'), metadata: {} };

    const met = build(service, ['0.1', '0.2']);
    expect((await met.affiliates.requestWithdrawal('aff-1', undefined, 'USD')).totalAmount).toBe(
      '0.3',
    );
    expect(await met.affiliates.getBalance('aff-1')).toMatchObject({ canWithdraw: true });

    const short = build(service, ['0.1', '0.1999']);
    await expect(short.affiliates.requestWithdrawal('aff-1', undefined, 'USD')).rejects.toThrow(
      'Minimum withdrawal amount is 0.3',
    );
    expect(await short.affiliates.getBalance('aff-1')).toMatchObject({ canWithdraw: false });
  });

  it('an existing row (column null, metadata 5) keeps its minimum of 5', async () => {
    const service = { minWithdrawalAmount: null, metadata: { minWithdrawalAmount: 5 } };

    const met = build(service, ['5']);
    expect((await met.affiliates.requestWithdrawal('aff-1', undefined, 'USD')).totalAmount).toBe(
      '5',
    );

    const short = build(service, ['4.9999']);
    await expect(short.affiliates.requestWithdrawal('aff-1', undefined, 'USD')).rejects.toThrow(
      'Minimum withdrawal amount is 5',
    );
    expect(await short.affiliates.getBalance('aff-1')).toMatchObject({
      minWithdrawalAmount: '5',
      canWithdraw: false,
    });
  });
});

describe('the amount of a withdrawal request, at the door', () => {
  const read = async (body: Record<string, unknown>) => {
    const dto = plainToInstance(RequestWithdrawalDto, body);
    const errors = await validate(dto as object, { whitelist: true, forbidNonWhitelisted: true });
    return { amount: dto.amount, valid: errors.length === 0, errors };
  };

  it.each([
    ['a JSON number', 12.5, '12.5'],
    ['a JSON number with four decimals', 12.3456, '12.3456'],
    ['a whole JSON number', 40, '40'],
    ['the smallest amount as a number', 0.0001, '0.0001'],
    ['a string', '12.3456', '12.3456'],
    ['a string with spaces around it', ' 7.10 ', '7.10'],
    [
      'a string with more digits than a double holds',
      '900719925474099.3001',
      '900719925474099.3001',
    ],
    ['the largest amount the column holds', '999999999999999.9999', '999999999999999.9999'],
    ['a number of fifteen significant digits', 12345678901.2345, '12345678901.2345'],
  ])('%s is accepted and arrives as decimal text', async (_name, sent, expected) => {
    const { amount, valid } = await read({ amount: sent });
    expect(valid).toBe(true);
    expect(amount).toBe(expected);
  });

  it.each([
    ['absent', {}],
    ['null', { amount: null }],
  ])('an %s amount means the whole balance', async (_name, body) => {
    const { amount, valid } = await read(body);
    expect(valid).toBe(true);
    expect(amount == null).toBe(true);
  });

  it.each([
    ['five decimals', 12.34567],
    ['five decimals as a string', '12.34567'],
    ['the float 0.1 + 0.2', 0.1 + 0.2],
    ['zero', 0],
    ['zero as a string', '0.0000'],
    ['a negative number', -1],
    ['a negative string', '-1'],
    ['an exponent', '1e2'],
    ['a number so small it prints as an exponent', 1e-7],
    ['a number so large it prints as an exponent', 1e21],
    ['hex', '0x10'],
    ['a plus sign', '+5'],
    ['an empty string', ''],
    ['text', 'all'],
    ['a number of more than fifteen significant digits', 900719925474099.3],
    ['a whole number past 2^53', 9007199254740993],
    ['sixteen integer digits', '1000000000000000'],
    ['a boolean', true],
    ['an array', [5]],
    ['an object', { value: 5 }],
  ])('%s is refused', async (_name, sent) => {
    const { valid, errors } = await read({ amount: sent });
    expect(valid).toBe(false);
    expect(errors[0].property).toBe('amount');
  });

  it('zero is told apart from a malformed amount', async () => {
    const zero = await read({ amount: 0 });
    expect(Object.values(zero.errors[0].constraints ?? {})).toEqual([
      'amount must be greater than zero',
    ]);
    const fine = await read({ amount: '1.23456' });
    expect(Object.values(fine.errors[0].constraints ?? {})).toEqual([
      'amount must be a decimal number with at most 4 decimal places',
    ]);
  });

  it('the currency is still a three-letter code', async () => {
    expect((await read({ amount: 5, currency: 'EUR' })).valid).toBe(true);
    expect((await read({ currency: 'EURO' })).valid).toBe(false);
  });

  it('what is not a number or a string is not an amount', () => {
    expect(parseDecimalAmount(Number.NaN)).toBeNull();
    expect(parseDecimalAmount(Number.POSITIVE_INFINITY)).toBeNull();
    expect(parseDecimalAmount(undefined)).toBeNull();
    expect(parseDecimalAmount(10n)).toBeNull();
    expect(parseDecimalAmount(0.1)).toBe('0.1');
  });
});

describe('a refund takes back exactly what was credited', () => {
  it('granted, settled and voided: the same decimal three times', async () => {
    // Granted: three orders' worth of level-1 commissions for one affiliate.
    const granted: Decimal[] = [];
    for (const basis of ['0.6667', '1.3333', '900719925474099.3001']) {
      const { service, written } = chain({ levels: [level(1, '0.15')] });
      await service.processMultiLevelCommissions('o-1', 'buyer', new Decimal(basis), 'USD', 's-1');
      granted.push(written()[0].amount);
    }
    // 0.100005 -> 0.1; 0.199995 -> 0.2; and the large one.
    expect(granted.map(String)).toEqual(['0.1', '0.2', '135107988821114.895']);
    const sum = '135107988821115.195';

    // Settled: the settlement job credits the sum of the rows it flipped.
    const settleTx: any = {
      $queryRaw: jest.fn().mockResolvedValue(granted.map((amount) => ({ amount }))),
      affiliate: { update: jest.fn() },
    };
    const scheduler = new CommissionSettlementScheduler(
      { $transaction: jest.fn(async (fn: any) => fn(settleTx)) } as any,
      {} as any,
    );
    await (scheduler as any).settleAffiliate('l1', at);
    const credited = settleTx.affiliate.update.mock.calls[0][0].data.totalEarned.increment;
    expect(credited.toString()).toBe(sum);

    // Voided: the refund takes the same rows back.
    const voidTx: any = {
      $queryRaw: jest
        .fn()
        .mockResolvedValue(granted.map((amount) => ({ affiliate_id: 'l1', amount }))),
      affiliate: { update: jest.fn() },
      affiliateCommission: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    await voidAffiliateCommissions({ logger: { warn: jest.fn() } } as any, 'o-1', voidTx);

    expect(voidTx.affiliate.update).toHaveBeenCalledTimes(1);
    const taken = voidTx.affiliate.update.mock.calls[0][0];
    expect(taken.where).toEqual({ id: 'l1' });
    expect(taken.data.totalEarned.decrement.toString()).toBe(sum);
    expect(taken.data.totalEarned.decrement.equals(credited)).toBe(true);
    expect(credited.minus(taken.data.totalEarned.decrement).isZero()).toBe(true);
  });

  it('each affiliate of the order gets back its own sum; pending rows are only marked', async () => {
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([
        { affiliate_id: 'l1', amount: new Decimal('0.1') },
        { affiliate_id: 'l2', amount: new Decimal('0.0001') },
        { affiliate_id: 'l1', amount: new Decimal('0.2') },
      ]),
      affiliate: { update: jest.fn() },
      affiliateCommission: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        count: jest.fn().mockResolvedValue(1),
      },
    };
    const warn = jest.fn();

    await voidAffiliateCommissions({ logger: { warn } } as any, 'o-9', tx);

    const taken = Object.fromEntries(
      tx.affiliate.update.mock.calls.map(([{ where, data }]: any) => [
        where.id,
        data.totalEarned.decrement.toString(),
      ]),
    );
    expect(taken).toEqual({ l1: '0.3', l2: '0.0001' });
    expect(tx.affiliateCommission.updateMany).toHaveBeenCalledWith({
      where: { orderId: 'o-9', status: 'pending' },
      data: { status: 'voided' },
    });
    // A commission already paid out stands, and somebody is told.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('need a manual clawback'));
  });
});
