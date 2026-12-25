import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { CreditsService } from '../src/credits/credits.service';
import { OutboxService } from '../src/outbox/outbox.service';

/**
 * A hold that ends has to know whether the period it took its credits from is
 * over. It used to ask the clock: "is there a `reset` row with a `created_at`
 * later than mine". Two rows written in the same millisecond do not answer
 * that:
 *
 * - a hold and the turnover after it, stamped with the same instant, read as
 *   "no turnover since", and the hold's credits went back into the NEW
 *   period: credits of a period that had ended, handed out again;
 * - a turnover and a hold taken after it within one millisecond read as
 *   "turned over", because the hold's own time comes back cut to the
 *   millisecond and the turnover's does not: credits of the new period
 *   expired.
 *
 * Now the balance counts its periods (`periodSeq`, one more per turnover,
 * behind the row lock) and the hold records the number it was taken in. The
 * rows here are forced onto the same millisecond, in both orders, and the
 * answer does not change. Against the real database; after every step
 * balance = totalGranted - totalUsed = the sum of the rows.
 */
const URL =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@localhost:5433/inite_billing_test?schema=billing';

describe('credit holds: a hold and a turnover in the same millisecond (integration)', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: URL } } });
  const outbox = new OutboxService(prisma as any);
  const credits = new CreditsService(prisma as any, undefined, outbox);

  let serviceId: string;
  let userId: string;

  beforeAll(async () => {
    const service = await prisma.service.create({
      data: {
        code: `hto-${randomUUID().slice(0, 8)}`,
        name: 'Hold and turnover order',
        apiKey: `test-${randomUUID()}`,
      },
    });
    serviceId = service.id;
  });
  beforeEach(() => {
    userId = `u-${randomUUID()}`;
  });
  afterAll(async () => {
    await prisma.outboxEvent.deleteMany({ where: { serviceId } });
    await prisma.creditBalance.deleteMany({ where: { serviceId } });
    await prisma.service.deleteMany({ where: { id: serviceId } });
    await prisma.$disconnect();
  });

  /** The balance, with the identities checked on the way. */
  const state = async () => {
    const b = await prisma.creditBalance.findFirstOrThrow({ where: { userId, serviceId } });
    const sum = await prisma.creditUsage.aggregate({
      where: { creditBalanceId: b.id },
      _sum: { amount: true },
    });
    expect({
      granted_minus_used: b.totalGranted - b.totalUsed,
      ledger_rows: sum._sum.amount ?? 0,
    }).toEqual({ granted_minus_used: b.balance, ledger_rows: b.balance });
    expect(b.totalGranted).toBeGreaterThanOrEqual(0);
    expect(b.totalUsed).toBeGreaterThanOrEqual(0);
    expect(b.periodBalance).toBeGreaterThanOrEqual(0);
    expect(b.periodBalance).toBeLessThanOrEqual(b.balance);
    return {
      period: b.periodBalance,
      purchased: b.balance - b.periodBalance,
      total: b.balance,
      granted: b.totalGranted,
      used: b.totalUsed,
    };
  };
  const period = (n: number, orderId = randomUUID()) =>
    credits.resetForPeriod({
      userId,
      serviceId,
      newBalance: n,
      resetsAt: new Date(Date.now() + 1e9),
      orderId,
      source: { source: 'subscription', periodEnd: new Date(Date.now() + 1e9) },
    });
  const hold = async (n: number) => {
    const key = `k-${randomUUID()}`;
    expect(
      await credits.consume({ userId, serviceId, amount: n, hold: true, idempotencyKey: key }),
    ).toMatchObject({ success: true });
    return key;
  };
  const rows = (type: string) =>
    prisma.creditUsage.findMany({ where: { userId, creditBalance: { serviceId }, type } });
  const periodSeq = async () =>
    (await prisma.creditBalance.findFirstOrThrow({ where: { userId, serviceId } })).periodSeq;

  /**
   * Put the open hold and the turnover's `reset` row into one millisecond:
   * each at `at` plus so many microseconds. The column keeps microseconds,
   * the hold's time is read back cut to the millisecond.
   */
  const AT = '2026-11-01T12:00:00.123Z';
  const stamp = async (micros: { hold: number; reset: number }) => {
    for (const [type, us] of [
      ['hold', micros.hold],
      ['reset', micros.reset],
    ] as const) {
      const changed = await prisma.$executeRaw`
        UPDATE billing.credit_usages
        SET created_at = ${AT}::timestamptz + (${us} * interval '1 microsecond')
        WHERE user_id = ${userId} AND type = ${type}`;
      expect(changed).toBe(1);
    }
    // What the test is about: both rows are the same millisecond to the code.
    const [h] = await rows('hold');
    const [r] = await rows('reset');
    expect(h.createdAt.getTime()).toBe(r.createdAt.getTime());
  };

  // The same instant to the microsecond, and each order within the millisecond.
  const SAME_MILLISECOND = [
    { name: 'the same microsecond', hold: 0, reset: 0 },
    { name: 'the hold stamped first', hold: 200, reset: 500 },
    { name: 'the turnover stamped first', hold: 500, reset: 200 },
  ];

  describe('the hold, then the turnover: what the hold kept of the old period expires', () => {
    /** 100 for the period, 60 held, the period turns over with 40 left, 50 for the next. */
    const holdThenTurnover = async (micros: { hold: number; reset: number }) => {
      await period(100);
      const key = await hold(60);
      await period(50);
      expect(await rows('reset')).toEqual([expect.objectContaining({ amount: -40 })]);
      await stamp(micros);
      expect(await state()).toEqual({
        period: 50,
        purchased: 0,
        total: 50,
        granted: 110,
        used: 60,
      });
      return key;
    };

    it.each(SAME_MILLISECOND)('released ($name): nothing goes back', async (micros) => {
      const key = await holdThenTurnover(micros);

      expect(await credits.releaseHold({ userId, idempotencyKey: key })).toBe(true);

      // Not 110: the 60 are credits of the period that ended.
      expect(await state()).toEqual({ period: 50, purchased: 0, total: 50, granted: 50, used: 0 });
      expect(await rows('expired')).toEqual([expect.objectContaining({ amount: -60 })]);
    });

    it.each(SAME_MILLISECOND)(
      'settled for less ($name): the charge stays, the rest expires',
      async (micros) => {
        const key = await holdThenTurnover(micros);

        expect(await credits.settleHold({ userId, idempotencyKey: key, amount: 20 })).toBe(true);

        // Not 90: the 40 that were not used are credits of the period that ended.
        expect(await state()).toEqual({
          period: 50,
          purchased: 0,
          total: 50,
          granted: 70,
          used: 20,
        });
        expect(await rows('expired')).toEqual([expect.objectContaining({ amount: -40 })]);
        expect(await rows('consume')).toEqual([expect.objectContaining({ amount: -20 })]);
      },
    );
  });

  describe('the turnover, then the hold: the hold took from the new period and gives back into it', () => {
    /** 100 for the period, it turns over with all 100 left, 50 for the next, 30 of those held. */
    const turnoverThenHold = async (micros: { hold: number; reset: number }) => {
      await period(100);
      await period(50);
      expect(await rows('reset')).toEqual([expect.objectContaining({ amount: -100 })]);
      const key = await hold(30);
      await stamp(micros);
      expect(await state()).toEqual({
        period: 20,
        purchased: 0,
        total: 20,
        granted: 50,
        used: 30,
      });
      return key;
    };

    it.each(SAME_MILLISECOND)('released ($name): all of it goes back', async (micros) => {
      const key = await turnoverThenHold(micros);

      expect(await credits.releaseHold({ userId, idempotencyKey: key })).toBe(true);

      // Not 20: the 30 are credits of the period that is running.
      expect(await state()).toEqual({ period: 50, purchased: 0, total: 50, granted: 50, used: 0 });
      expect(await rows('expired')).toEqual([]);
    });

    it.each(SAME_MILLISECOND)(
      'settled for less ($name): the rest goes back into the period',
      async (micros) => {
        const key = await turnoverThenHold(micros);

        expect(await credits.settleHold({ userId, idempotencyKey: key, amount: 10 })).toBe(true);

        expect(await state()).toEqual({
          period: 40,
          purchased: 0,
          total: 40,
          granted: 50,
          used: 10,
        });
        expect(await rows('expired')).toEqual([]);
        expect(await rows('consume')).toEqual([expect.objectContaining({ amount: -10 })]);
      },
    );
  });

  describe('the count of periods', () => {
    it('is one more per turnover, not per request: a replayed period does not end a hold', async () => {
      const first = randomUUID();
      const next = randomUUID();
      await period(100, first);
      expect(await periodSeq()).toBe(1);
      await period(50, next);
      expect(await periodSeq()).toBe(2);
      const key = await hold(30);
      expect((await rows('hold'))[0].metadata).toMatchObject({ heldInPeriod: 2 });

      // Both periods again, as a redelivered payment does.
      await period(50, next);
      await period(100, first);
      expect(await periodSeq()).toBe(2);

      expect(await credits.releaseHold({ userId, idempotencyKey: key })).toBe(true);
      expect(await state()).toEqual({ period: 50, purchased: 0, total: 50, granted: 50, used: 0 });
    });

    it('a caller cannot name the period of its own hold', async () => {
      await period(100);
      const key = `k-${randomUUID()}`;
      await credits.consume({
        userId,
        serviceId,
        amount: 60,
        hold: true,
        idempotencyKey: key,
        metadata: { heldInPeriod: 99 },
      });
      expect((await rows('hold'))[0].metadata).toMatchObject({ heldInPeriod: 1 });
      await period(50);

      expect(await credits.releaseHold({ userId, idempotencyKey: key })).toBe(true);
      expect(await state()).toEqual({ period: 50, purchased: 0, total: 50, granted: 50, used: 0 });
    });
  });

  describe('a hold taken before the count existed (no period on its row)', () => {
    /** As such a row is: everything but the period it was taken in. */
    const forget = async () => {
      const [h] = await rows('hold');
      const { heldInPeriod: _gone, ...metadata } = h.metadata as Record<string, any>;
      await prisma.creditUsage.update({ where: { id: h.id }, data: { metadata } });
    };
    const tick = () => new Promise((r) => setTimeout(r, 5));

    it('is told by time, as before: a later turnover expires what it kept', async () => {
      await period(100);
      const key = await hold(60);
      await forget();
      await tick();
      await period(50);

      expect(await credits.releaseHold({ userId, idempotencyKey: key })).toBe(true);
      expect(await state()).toEqual({ period: 50, purchased: 0, total: 50, granted: 50, used: 0 });
      expect(await rows('expired')).toEqual([expect.objectContaining({ amount: -60 })]);
    });

    it('is told by time, as before: no turnover since, all of it goes back', async () => {
      await period(100);
      await period(50);
      await tick();
      const key = await hold(30);
      await forget();

      expect(await credits.releaseHold({ userId, idempotencyKey: key })).toBe(true);
      expect(await state()).toEqual({ period: 50, purchased: 0, total: 50, granted: 50, used: 0 });
      expect(await rows('expired')).toEqual([]);
    });
  });
});
