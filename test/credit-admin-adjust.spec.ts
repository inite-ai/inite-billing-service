import { randomUUID } from 'crypto';
import { BadRequestException, HttpException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { CreditsService } from '../src/credits/credits.service';
import { ActionRegistryService } from '../src/assistant/actions/action-registry';
import { AdminCreditsService } from '../src/admin/services/admin-credits.service';
import { SecurityEventsService } from '../src/security-events/security-events.service';
import { SecurityEventsStore } from '../src/security-events/security-events.store';
import { OutboxService } from '../src/outbox/outbox.service';
import { describeException, problemDocument } from '../src/common/problem/problem';
import { isProblemCode } from '../src/common/problem/problem-catalogue';

/**
 * The operator's correction of a balance, against the real database: what it
 * refuses, and that the books hold after every call, refused or not.
 */
const URL =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@localhost:5433/inite_billing_test?schema=billing';

describe('admin adjust (integration)', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: URL } } });
  const outbox = new OutboxService(prisma as any);
  const credits = new CreditsService(prisma as any, undefined, outbox);

  let serviceId: string;
  let userId: string;

  beforeAll(async () => {
    const tag = randomUUID().slice(0, 8);
    const service = await prisma.service.create({
      data: { code: `caa-${tag}`, name: 'Admin adjust', apiKey: `test-${randomUUID()}` },
    });
    serviceId = service.id;
  });
  beforeEach(() => {
    userId = `u-${randomUUID()}`;
  });
  afterAll(async () => {
    await prisma.outboxEvent.deleteMany({ where: { serviceId } });
    await prisma.creditBalance.deleteMany({ where: { serviceId } });
    await prisma.service.delete({ where: { id: serviceId } });
    await prisma.$disconnect();
  });

  /** The balance and its rows, with the ledger's identities checked on every read. */
  const books = async () => {
    const b = await prisma.creditBalance.findFirstOrThrow({ where: { userId, serviceId } });
    const rows = await prisma.creditUsage.findMany({
      where: { creditBalanceId: b.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(b.balance).toBe(b.totalGranted - b.totalUsed);
    expect(rows.reduce((sum, r) => sum + r.amount, 0)).toBe(b.balance);
    expect(b.totalGranted).toBeGreaterThanOrEqual(0);
    expect(b.totalUsed).toBeGreaterThanOrEqual(0);
    return {
      balance: b.balance,
      period: b.periodBalance,
      granted: b.totalGranted,
      used: b.totalUsed,
      rows: rows.length,
    };
  };
  const pack = (n: number) =>
    credits.grant({
      userId,
      serviceId,
      amount: n,
      orderId: randomUUID(),
      source: { source: 'pack' },
    });
  const period = (n: number) =>
    credits.resetForPeriod({
      userId,
      serviceId,
      newBalance: n,
      resetsAt: new Date(Date.now() + 1e9),
      orderId: randomUUID(),
      source: { source: 'subscription', periodEnd: new Date(Date.now() + 1e9) },
    });
  const adjust = (amount: number) =>
    credits.adminAdjust({ userId, serviceId, amount, description: 'correction' });
  const refusal = async (call: Promise<unknown>): Promise<any> => {
    try {
      await call;
    } catch (e) {
      return e;
    }
    throw new Error('the call was not refused');
  };

  it('a debit comes off what was granted, never onto what the customer used', async () => {
    await pack(100);
    expect((await credits.consume({ userId, serviceId, amount: 30 })).success).toBe(true);
    expect(await books()).toMatchObject({ balance: 70, granted: 100, used: 30 });

    await adjust(20);
    expect(await books()).toMatchObject({ balance: 90, granted: 120, used: 30 });

    await adjust(-50);
    expect(await books()).toMatchObject({ balance: 40, granted: 70, used: 30 });

    const row = await prisma.creditUsage.findFirstOrThrow({
      where: { userId, type: 'admin_adjust', amount: { lt: 0 } },
    });
    expect(row).toMatchObject({ amount: -50, description: 'correction' });

    // All of what is left, to the last credit.
    await adjust(-40);
    expect(await books()).toMatchObject({ balance: 0, granted: 30, used: 30 });
  });

  it('takes purchased credits first and the rest from the period, with the books kept', async () => {
    await pack(30);
    await period(50);
    await adjust(-40);
    expect(await books()).toMatchObject({ balance: 40, period: 40, granted: 40, used: 0 });
    await adjust(5);
    expect(await books()).toMatchObject({ balance: 45, period: 40, granted: 45, used: 0 });
  });

  it('refuses a debit the balance does not cover as a 409 problem, and writes nothing', async () => {
    await pack(10);
    const before = await books();

    const e = await refusal(adjust(-11));
    expect(e).toBeInstanceOf(HttpException);
    expect(e.getStatus()).toBe(409);
    expect(e.getResponse()).toMatchObject({
      statusCode: 409,
      code: 'adjust_exceeds_balance',
      balance: 10,
      requested: -11,
    });
    expect(e.message).toContain('balance');

    expect(isProblemCode('adjust_exceeds_balance')).toBe(true);
    const problem = problemDocument(e, describeException(e)!);
    expect(problem).toMatchObject({
      type: 'https://billing.inite.ai/docs/problems#adjust_exceeds_balance',
      status: 409,
      code: 'adjust_exceeds_balance',
      balance: 10,
      requested: -11,
    });

    expect(await books()).toEqual(before);
  });

  it('refuses a debit from a balance in debt', async () => {
    const orderId = randomUUID();
    await credits.grant({ userId, serviceId, amount: 20, orderId, source: { source: 'pack' } });
    await credits.consume({ userId, serviceId, amount: 20 });
    const grant = await prisma.creditUsage.findFirstOrThrow({ where: { orderId, type: 'grant' } });
    await credits.revokeGrant({ userId, serviceId, amount: 20, orderId, grant });
    const b = await prisma.creditBalance.findFirstOrThrow({ where: { userId, serviceId } });
    expect(b.balance).toBe(-20);

    const e = await refusal(adjust(-1));
    expect(e.getResponse()).toMatchObject({ code: 'adjust_exceeds_balance', balance: -20 });
    const after = await prisma.creditBalance.findFirstOrThrow({ where: { userId, serviceId } });
    expect(after).toMatchObject({ balance: -20, totalGranted: 0, totalUsed: 20 });
  });

  it.each([
    ['zero', 0],
    ['a fraction', 1.5],
    ['a negative fraction', -0.5],
    ['NaN', Number.NaN],
    ['infinity', Number.POSITIVE_INFINITY],
    ['a string', '5' as unknown as number],
  ])('refuses an amount of %s as a 400, and writes nothing', async (_name, amount) => {
    await pack(10);
    const before = await books();
    const e = await refusal(adjust(amount));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(e.getStatus()).toBe(400);
    expect(await books()).toEqual(before);
  });

  it('refuses a zero adjust for a user with no balance without creating one', async () => {
    await expect(adjust(0)).rejects.toBeInstanceOf(BadRequestException);
    expect(await prisma.creditBalance.findFirst({ where: { userId, serviceId } })).toBeNull();
  });

  describe("the assistant's confirmed action", () => {
    // The use case the admin route runs, on the real ledger and the real
    // `security_events` table: the action reached the ledger directly before,
    // which moved the balance and left no record of the operator.
    const store = new SecurityEventsStore(prisma as any);
    const events = new SecurityEventsService(prisma as any, store);
    const registry = new ActionRegistryService(
      prisma as any,
      {} as any,
      {} as any,
      new AdminCreditsService(credits, events),
      {} as any,
    );
    const action = registry.get('adjust_credits')!;
    const ctx = { userId: 'operator-1', approverId: 'operator-1' };
    const records = () =>
      prisma.securityEvent.findMany({
        where: { event: 'credits.adjusted_by_operator', targetId: userId },
      });

    afterAll(() => events.onModuleDestroy());
    afterEach(async () => {
      jest.restoreAllMocks();
      await prisma.securityEvent.deleteMany({ where: { targetId: userId } });
    });

    it('fails with the balance and the debit, not an internal error', async () => {
      await pack(10);
      const before = await books();

      // What the assistant stores on the failed action and tells the operator.
      const e = await refusal(
        action.execute({ userId, serviceId, amount: -25, description: 'clawback' }, ctx),
      );
      expect(String(e.message)).toBe(
        'Cannot adjust by -25: the balance is 10 and does not cover it. The adjustment would leave a negative balance.',
      );
      expect(await books()).toEqual(before);
      // An adjustment that did not happen has no record.
      expect(await records()).toEqual([]);

      await expect(
        action.validate({ userId, serviceId, amount: 0, description: 'nothing' }, ctx as any),
      ).rejects.toThrow();
      expect(
        await action.execute({ userId, serviceId, amount: -4, description: 'clawback' }, ctx),
      ).toEqual({ balance: 6 });
      expect(await books()).toMatchObject({ balance: 6, granted: 6, used: 0 });
    });

    it('writes the record of the operator with the adjustment, without the wording', async () => {
      await pack(10);
      await action.execute(
        { userId, serviceId, amount: 5, description: 'goodwill, ticket 12' },
        ctx,
      );
      expect(await books()).toMatchObject({ balance: 15, granted: 15 });

      const rows = await records();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        event: 'credits.adjusted_by_operator',
        outcome: 'success',
        targetId: userId,
        details: { amount: 5, serviceId, via: 'assistant' },
      });
      expect(JSON.stringify(rows[0].details)).not.toContain('goodwill');
    });

    it('does not move the balance when the record cannot be written', async () => {
      await pack(10);
      const before = await books();
      jest.spyOn(store, 'insert').mockRejectedValue(new Error('row not written'));

      const e = await refusal(
        action.execute({ userId, serviceId, amount: 5, description: 'goodwill' }, ctx),
      );
      expect(String(e.message)).toBe('row not written');
      // The balance, the totals and the ledger rows: all as they were.
      expect(await books()).toEqual(before);
      expect(await records()).toEqual([]);
    });
  });

  it('keeps the books when debits race for the same credits', async () => {
    await pack(100);
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => adjust(-30)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    expect(await books()).toMatchObject({ balance: 10, granted: 10, used: 0 });
  });
});

describe('usage history paging', () => {
  const reads = () => {
    const prisma: any = {
      creditUsage: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    return { prisma, service: new CreditsService(prisma, undefined, { emit: jest.fn() } as any) };
  };
  const asked = async (params: { page?: any; limit?: any }) => {
    const { prisma, service } = reads();
    await service.getUsageHistory('user-1', params);
    const { skip, take } = prisma.creditUsage.findMany.mock.calls[0][0];
    return { skip, take };
  };

  it('never asks the database for more than a hundred rows', async () => {
    expect(await asked({ limit: 100_000 })).toEqual({ skip: 0, take: 100 });
    expect(await asked({ limit: 101, page: 2 })).toEqual({ skip: 100, take: 100 });
    expect(await asked({ limit: 100 })).toEqual({ skip: 0, take: 100 });
    expect(await asked({ limit: Number.POSITIVE_INFINITY })).toEqual({ skip: 0, take: 20 });
  });

  it('falls back to twenty a page and the first page for anything that is not a count', async () => {
    expect(await asked({})).toEqual({ skip: 0, take: 20 });
    expect(await asked({ limit: Number.NaN, page: Number.NaN })).toEqual({ skip: 0, take: 20 });
    expect(await asked({ limit: 'abc', page: 'abc' })).toEqual({ skip: 0, take: 20 });
    expect(await asked({ limit: 0 })).toEqual({ skip: 0, take: 20 });
  });

  it('asks for at least one row and never a page before the first', async () => {
    expect(await asked({ limit: -5, page: -3 })).toEqual({ skip: 0, take: 1 });
    expect(await asked({ limit: 10, page: 0 })).toEqual({ skip: 0, take: 10 });
    expect(await asked({ limit: 10.7, page: 2.9 })).toEqual({ skip: 10, take: 10 });
    expect(await asked({ limit: 10, page: 3 })).toEqual({ skip: 20, take: 10 });
  });
});
