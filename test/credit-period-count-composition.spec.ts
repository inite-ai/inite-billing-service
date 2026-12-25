import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { RequestUser } from '../src/auth/decorators/user.decorator';
import { CreditsController } from '../src/credits/credits.controller';
import { CreditsService } from '../src/credits/credits.service';
import { ConsumeCreditsDto } from '../src/credits/dto/credits.dto';
import { OutboxService } from '../src/outbox/outbox.service';

/**
 * Three changes to the ledger, together, against the real database:
 *
 * - a balance counts its periods and a hold tells by that count, not by the
 *   clock, whether its period has ended;
 * - a refund takes what is left of its grant, after an operator's debit and
 *   with a hold open, and the end of the hold does not take it again;
 * - POST /v1/credits/consume charges once per `idempotencyKey`.
 *
 * The second asks one more question of order: did a turnover come after the
 * refund. It is answered by count as well (the refund records the period it
 * was made in, the turnover's rows the period they end), and the rows here
 * are put into one millisecond to show that the answer does not depend on
 * their times.
 *
 * After every step: balance = totalGranted - totalUsed = the sum of the rows.
 */
const URL =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@localhost:5433/inite_billing_test?schema=billing';

describe('credit ledger: the count of periods with refunds, debits and keys (integration)', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: URL } } });
  const outbox = new OutboxService(prisma as any);
  const credits = new CreditsService(prisma as any, undefined, outbox);
  const controller = new CreditsController(credits, {} as any);

  let serviceId: string;
  let userId: string;

  beforeAll(async () => {
    const service = await prisma.service.create({
      data: {
        code: `cpc-${randomUUID().slice(0, 8)}`,
        name: 'Credit period count composition',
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

  /** Keeps the steps apart in time, so that only what `stamp` joins is joined. */
  const tick = () => new Promise((r) => setTimeout(r, 5));

  /** The balance, with the identities checked on the way. A refund may leave a debt. */
  const state = async () => {
    await tick();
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
    return {
      period: b.periodBalance,
      total: b.balance,
      granted: b.totalGranted,
      used: b.totalUsed,
    };
  };
  const rows = (type: string) =>
    prisma.creditUsage.findMany({
      where: { userId, creditBalance: { serviceId }, type },
      orderBy: [{ createdAt: 'asc' }, { amount: 'asc' }],
    });
  const grantOf = (orderId: string) =>
    prisma.creditUsage.findFirstOrThrow({ where: { orderId, type: 'grant' } });
  const periodSeq = async () =>
    (await prisma.creditBalance.findFirstOrThrow({ where: { userId, serviceId } })).periodSeq;

  const period = async (n: number) => {
    const orderId = randomUUID();
    await credits.resetForPeriod({
      userId,
      serviceId,
      newBalance: n,
      resetsAt: new Date(Date.now() + 1e9),
      orderId,
      source: { source: 'subscription', periodEnd: new Date(Date.now() + 1e9) },
    });
    await state();
    return orderId;
  };
  const topUpPeriod = async (n: number) => {
    const orderId = randomUUID();
    await credits.grant({ userId, serviceId, amount: n, orderId, bucket: 'period' });
    await state();
    return orderId;
  };
  const hold = async (n: number, key = `k-${randomUUID()}`) => {
    expect(
      await credits.consume({ userId, serviceId, amount: n, hold: true, idempotencyKey: key }),
    ).toMatchObject({ success: true });
    await state();
    return key;
  };
  const release = async (key: string) => {
    expect(await credits.releaseHold({ userId, idempotencyKey: key })).toBe(true);
    return state();
  };
  const settle = async (key: string, amount: number) => {
    expect(await credits.settleHold({ userId, idempotencyKey: key, amount })).toBe(true);
    return state();
  };
  const adjust = async (n: number) => {
    await credits.adminAdjust({ userId, serviceId, amount: n, description: 'correction' });
    return state();
  };
  /** The refund of an order, as the payment orchestrator makes it. */
  const refund = async (orderId: string) => {
    const grant = await grantOf(orderId);
    await credits.revokeGrant({
      userId,
      serviceId,
      amount: grant.amount,
      orderId,
      grant: { id: grant.id, metadata: grant.metadata },
    });
    return state();
  };

  /**
   * Put rows into one millisecond: the first row's own, each at so many
   * microseconds into it. The column keeps microseconds; a row's time is read
   * back cut to the millisecond. Rows not named keep their times, so what was
   * written before the first and after the last still is.
   */
  const stamp = async (stamped: Array<{ id: string; createdAt: Date }>, micros: number[]) => {
    const at = stamped[0].createdAt.toISOString();
    for (const [i, row] of stamped.entries()) {
      const changed = await prisma.$executeRaw`
        UPDATE billing.credit_usages
        SET created_at = ${at}::timestamptz + (${micros[i]} * interval '1 microsecond')
        WHERE id = ${row.id}::uuid`;
      expect(changed).toBe(1);
    }
    const now = await prisma.creditUsage.findMany({
      where: { id: { in: stamped.map((r) => r.id) } },
    });
    // What these tests are about: the rows are one millisecond to the code.
    expect(new Set(now.map((r) => r.createdAt.getTime())).size).toBe(1);
  };
  // The same instant to the microsecond, and both orders within the millisecond.
  const SAME_MILLISECOND = [
    { name: 'the same microsecond', micros: [0, 0, 0, 0] },
    { name: 'stamped in the order they happened', micros: [100, 200, 300, 400] },
    { name: 'stamped in the opposite order', micros: [400, 300, 200, 100] },
  ];

  /** The same steps on a fresh customer with the hold ended before everything else. */
  const otherOrder = async (run: (endFirst: boolean) => Promise<unknown>) => {
    const holdOpen = await run(false);
    userId = `u-${randomUUID()}`;
    expect(await run(true)).toEqual(holdOpen);
    return holdOpen;
  };

  describe('a refund across a turnover with a hold open, all in one millisecond', () => {
    it.each(SAME_MILLISECOND)(
      'hold, turnover, refund ($name): the held credits are taken once',
      async ({ micros }) => {
        const final = await otherOrder(async (endFirst) => {
          const order = await period(100);
          const key = await hold(30);
          if (endFirst) await release(key);
          await period(50);
          const refunded = await refund(order);
          if (endFirst) return refunded;
          // The refund took the 30 held out of the new period, for now.
          expect(refunded).toEqual({ period: 20, total: 20, granted: 50, used: 30 });
          await stamp(
            [
              ...(await rows('hold')),
              ...(await rows('reset')),
              ...(await rows('purchase_reversal')),
            ],
            micros,
          );
          const released = await release(key);
          expect(await rows('expired')).toEqual([]);
          return released;
        });
        expect(final).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
      },
    );

    it.each(SAME_MILLISECOND)(
      'hold, turnover, refund, settled for less ($name): the charge is owed, the rest is not',
      async ({ micros }) => {
        const final = await otherOrder(async (endFirst) => {
          const order = await period(100);
          const key = await hold(30);
          if (endFirst) await settle(key, 10);
          await period(50);
          const refunded = await refund(order);
          if (endFirst) return refunded;
          await stamp(
            [
              ...(await rows('hold')),
              ...(await rows('reset')),
              ...(await rows('purchase_reversal')),
            ],
            micros,
          );
          return settle(key, 10);
        });
        expect(final).toEqual({ period: 40, total: 40, granted: 50, used: 10 });
      },
    );

    it.each(SAME_MILLISECOND)(
      'hold, refund, turnover ($name): the debt the new period settled is given back, once',
      async ({ micros }) => {
        const final = await otherOrder(async (endFirst) => {
          const order = await period(100);
          const key = await hold(30);
          if (endFirst) await release(key);
          await refund(order);
          await period(50);
          if (endFirst) return state();
          expect(await state()).toEqual({ period: 20, total: 20, granted: 50, used: 30 });
          expect(await rows('purchase_reversal')).toEqual([
            expect.objectContaining({
              metadata: expect.objectContaining({ revokedInPeriod: 1 }),
            }),
          ]);
          expect(await rows('reset')).toEqual([
            expect.objectContaining({
              amount: 0,
              metadata: { expiredGrantId: null, endsPeriod: 1, periodDebt: 30 },
            }),
          ]);
          await stamp(
            [
              ...(await rows('hold')),
              ...(await rows('purchase_reversal')),
              ...(await rows('reset')),
            ],
            micros,
          );
          const released = await release(key);
          // Claimed: told by time, a turnover in the refund's millisecond was
          // not "after" it and its debt was left standing for another hold.
          expect(await rows('reset')).toEqual([
            expect.objectContaining({
              amount: 0,
              metadata: { expiredGrantId: null, endsPeriod: 1, periodDebt: 0 },
            }),
          ]);
          return released;
        });
        expect(final).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
      },
    );

    it.each(SAME_MILLISECOND)(
      'two holds, refund, turnover ($name): one debt is claimed once',
      async ({ micros }) => {
        const final = await otherOrder(async (endFirst) => {
          const order = await period(100);
          const first = await hold(30);
          const second = await hold(30);
          if (endFirst) {
            await release(first);
            await release(second);
          }
          await refund(order);
          await period(50);
          if (endFirst) return state();
          await stamp(
            [
              ...(await rows('hold')),
              ...(await rows('purchase_reversal')),
              ...(await rows('reset')),
            ],
            micros,
          );
          expect(await release(first)).toEqual({ period: 20, total: 20, granted: 50, used: 30 });
          const released = await release(second);
          expect((await rows('reset'))[0].metadata).toMatchObject({ periodDebt: 0 });
          return released;
        });
        expect(final).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
      },
    );

    it.each(SAME_MILLISECOND)(
      'hold, turnover, refund, a second turnover that expired less for it ($name): nothing comes back',
      async ({ micros }) => {
        const final = await otherOrder(async (endFirst) => {
          const order = await period(100);
          const key = await hold(30);
          if (endFirst) await release(key);
          await period(50);
          await refund(order);
          // Refund first: 20 are left to expire here where 50 would have been.
          await period(50);
          if (endFirst) return state();
          const [, second] = await prisma.creditUsage.findMany({
            where: { userId, creditBalance: { serviceId }, type: 'reset' },
            orderBy: { createdAt: 'asc' },
          });
          expect(second).toMatchObject({ amount: -20, metadata: { endsPeriod: 2 } });
          // The refund and the turnover after it, in one millisecond.
          await stamp([...(await rows('purchase_reversal')), second], micros);
          // Not 80: the second turnover already expired 30 less for the refund.
          return release(key);
        });
        expect(final).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
      },
    );

    it.each(SAME_MILLISECOND)(
      'a top-up refunded with the bucket left positive, then the turnover ($name): nothing comes back',
      async ({ micros }) => {
        const final = await otherOrder(async (endFirst) => {
          await period(100);
          const topUp = await topUpPeriod(50);
          const key = await hold(30);
          if (endFirst) await release(key);
          // 120 left with the hold open; the refund of the top-up leaves 70.
          await refund(topUp);
          await period(50);
          if (endFirst) return state();
          expect(await state()).toEqual({ period: 50, total: 50, granted: 80, used: 30 });
          await stamp([...(await rows('purchase_reversal')), ...(await rows('reset'))], micros);
          const released = await release(key);
          // Not 80: the turnover expired 70 where it would have expired 100.
          expect(await rows('expired')).toEqual([expect.objectContaining({ amount: -30 })]);
          return released;
        });
        expect(final).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
      },
    );
  });

  describe("an operator's debit, then a refund, across a turnover with a hold open", () => {
    it.each(SAME_MILLISECOND)(
      'hold, debit, turnover, refund ($name): burned, expired and held credits are each taken once',
      async ({ micros }) => {
        const final = await otherOrder(async (endFirst) => {
          const order = await period(100);
          const key = await hold(30);
          if (endFirst) await release(key);
          // The debit burns 20 of the period's grant.
          await adjust(-20);
          const grant = await grantOf(order);
          expect((await rows('admin_adjust'))[0].metadata).toEqual({
            burnedGrants: [{ grantId: grant.id, amount: 20 }],
          });
          await period(50);
          const refunded = await refund(order);
          if (endFirst) return refunded;
          // 100 less 50 expired and 20 burned: the 30 held, out of the new period for now.
          expect(refunded).toEqual({ period: 20, total: 20, granted: 50, used: 30 });
          await stamp(
            [
              ...(await rows('hold')),
              ...(await rows('reset')),
              ...(await rows('purchase_reversal')),
            ],
            micros,
          );
          const released = await release(key);
          expect(await rows('expired')).toEqual([]);
          return released;
        });
        expect(final).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
      },
    );

    it.each(SAME_MILLISECOND)(
      'hold, debit, refund, turnover ($name): the debt is the held credits, given back once',
      async ({ micros }) => {
        const final = await otherOrder(async (endFirst) => {
          const order = await period(100);
          const key = await hold(30);
          if (endFirst) await release(key);
          await adjust(-20);
          const refunded = await refund(order);
          if (!endFirst) {
            // 80 taken of a bucket of 50: the 30 held are the debt.
            expect(refunded).toEqual({ period: -30, total: -30, granted: 0, used: 30 });
          }
          await period(50);
          if (endFirst) return state();
          await stamp(
            [
              ...(await rows('hold')),
              ...(await rows('purchase_reversal')),
              ...(await rows('reset')),
            ],
            micros,
          );
          const released = await release(key);
          expect((await rows('reset'))[0].metadata).toMatchObject({ periodDebt: 0 });
          return released;
        });
        expect(final).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
      },
    );

    it('hold, turnover, debit of the new period, refund of the old order: the debit is not counted against the old grant', async () => {
      const final = await otherOrder(async (endFirst) => {
        const order = await period(100);
        const key = await hold(30);
        if (endFirst) await release(key);
        const next = await period(50);
        await adjust(-20);
        expect((await rows('admin_adjust'))[0].metadata).toEqual({
          burnedGrants: [{ grantId: (await grantOf(next)).id, amount: 20 }],
        });
        const refunded = await refund(order);
        return endFirst ? refunded : release(key);
      });
      expect(final).toEqual({ period: 30, total: 30, granted: 30, used: 0 });
    });
  });

  describe('rows written before they recorded a period', () => {
    /** As such rows are: everything but the period numbers. */
    const forget = async () => {
      for (const type of ['hold', 'purchase_reversal', 'reset']) {
        for (const row of await rows(type)) {
          const {
            heldInPeriod: _held,
            revokedInPeriod: _revoked,
            endsPeriod: _ends,
            ...metadata
          } = row.metadata as Record<string, any>;
          await prisma.creditUsage.update({ where: { id: row.id }, data: { metadata } });
        }
      }
    };

    it('hold, refund, turnover: told by time, as before, and the debt is given back once', async () => {
      const order = await period(100);
      const key = await hold(30);
      await refund(order);
      await period(50);
      await forget();
      expect(await rows('reset')).toEqual([
        expect.objectContaining({ metadata: { expiredGrantId: null, periodDebt: 30 } }),
      ]);

      expect(await release(key)).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
      expect(await rows('reset')).toEqual([
        expect.objectContaining({ metadata: { expiredGrantId: null, periodDebt: 0 } }),
      ]);
    });

    it('hold, turnover, refund, a second turnover: told by time, as before, nothing comes back', async () => {
      const order = await period(100);
      const key = await hold(30);
      await period(50);
      await refund(order);
      await period(50);
      await forget();

      expect(await release(key)).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
    });

    it('a refund that recorded its period and a turnover that did not are told by time', async () => {
      const order = await period(100);
      const key = await hold(30);
      await refund(order);
      await period(50);
      const [mark] = await rows('reset');
      await prisma.creditUsage.update({
        where: { id: mark.id },
        data: { metadata: { expiredGrantId: null, periodDebt: 30 } },
      });

      expect(await release(key)).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
      expect((await rows('reset'))[0].metadata).toEqual({ expiredGrantId: null, periodDebt: 0 });
    });
  });

  describe('a turnover made by a release that does not count periods', () => {
    /**
     * As the previous release starts a period, beside this one during a
     * deploy or after a rollback: the same rows without the period they end,
     * and nothing added to the count.
     */
    const uncountedPeriod = async (n: number) => {
      const before = (await rows('reset')).map((r) => r.id);
      await period(n);
      for (const row of await rows('reset')) {
        if (before.includes(row.id)) continue;
        const { endsPeriod: _ends, ...metadata } = row.metadata as Record<string, any>;
        await prisma.creditUsage.update({ where: { id: row.id }, data: { metadata } });
      }
      await prisma.creditBalance.updateMany({
        where: { userId, serviceId },
        data: { periodSeq: { decrement: 1 } },
      });
    };

    it('ends the period of a hold that recorded its number: what the hold kept expires', async () => {
      await period(100);
      const key = await hold(60);
      await uncountedPeriod(50);
      expect(await periodSeq()).toBe(1);
      expect((await rows('hold'))[0].metadata).toMatchObject({ heldInPeriod: 1 });

      // Not 110: the count did not move, the turnover's own row says it happened.
      expect(await release(key)).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
      expect(await rows('expired')).toEqual([expect.objectContaining({ amount: -60 })]);
    });

    it('settled for less: the charge stays, the rest expires', async () => {
      await period(100);
      const key = await hold(60);
      await uncountedPeriod(50);

      expect(await settle(key, 20)).toEqual({ period: 50, total: 50, granted: 70, used: 20 });
      expect(await rows('expired')).toEqual([expect.objectContaining({ amount: -40 })]);
    });

    it('does not end the period of a hold taken after it', async () => {
      await period(100);
      await uncountedPeriod(50);
      const key = await hold(30);
      expect((await rows('hold'))[0].metadata).toMatchObject({ heldInPeriod: 1 });

      expect(await release(key)).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
      expect(await rows('expired')).toEqual([]);
    });

    it('a hold before it and a hold after it, then a counted turnover: both periods have ended', async () => {
      await period(100);
      const first = await hold(60);
      await uncountedPeriod(50);
      const second = await hold(30);
      expect(await release(first)).toEqual({ period: 20, total: 20, granted: 50, used: 30 });
      await period(40);
      expect(await periodSeq()).toBe(2);

      expect(await release(second)).toEqual({ period: 40, total: 40, granted: 40, used: 0 });
    });

    it("with a refund of the hold's grant before it: the debt it settled is given back once", async () => {
      const final = await otherOrder(async (endFirst) => {
        const order = await period(100);
        const key = await hold(30);
        if (endFirst) await release(key);
        await refund(order);
        await uncountedPeriod(50);
        return endFirst ? state() : release(key);
      });
      expect(final).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
    });
  });

  describe('one charge per idempotencyKey, across a turnover', () => {
    const service = (): RequestUser => ({ userId: 'svc', roles: [], isService: true, serviceId });
    const consume = (body: Partial<ConsumeCreditsDto>) =>
      controller.consumeCredits(service(), { userId, ...body } as ConsumeCreditsDto);
    const refusal = async (p: Promise<unknown>) => {
      const e: any = await p.then(
        () => null,
        (err) => err,
      );
      expect(e).not.toBeNull();
      return { status: e.getStatus(), ...e.getResponse() };
    };

    it('a call repeated after its period ended is a replay, not a charge to the new period', async () => {
      await period(100);
      expect(await consume({ amount: 10, idempotencyKey: 'call-1' })).toEqual({
        success: true,
        remainingBalance: 90,
      });
      await period(50);
      expect(await state()).toEqual({ period: 50, total: 50, granted: 60, used: 10 });

      expect(await consume({ amount: 10, idempotencyKey: 'call-1' })).toEqual({
        success: true,
        remainingBalance: 50,
        replayed: true,
      });
      expect(await state()).toEqual({ period: 50, total: 50, granted: 60, used: 10 });
      expect(await rows('consume')).toHaveLength(1);
      expect(await periodSeq()).toBe(2);
    });

    it('the same key for another amount after the turnover is 409 and nothing moves', async () => {
      await period(100);
      await consume({ amount: 10, idempotencyKey: 'call-1' });
      await period(50);

      expect(await refusal(consume({ amount: 25, idempotencyKey: 'call-1' }))).toMatchObject({
        status: 409,
        code: 'idempotency_key_reused',
      });
      expect(await state()).toEqual({ period: 50, total: 50, granted: 60, used: 10 });
      expect(await rows('consume')).toHaveLength(1);
    });

    it('a call refused for want of credits keeps no key: after the turnover it is charged to the new period', async () => {
      await period(5);
      expect(await consume({ amount: 10, idempotencyKey: 'call-1' })).toMatchObject({
        success: false,
      });
      await period(50);

      expect(await consume({ amount: 10, idempotencyKey: 'call-1' })).toEqual({
        success: true,
        remainingBalance: 40,
      });
      expect(await consume({ amount: 10, idempotencyKey: 'call-1' })).toMatchObject({
        replayed: true,
      });
      expect(await state()).toEqual({ period: 40, total: 40, granted: 50, used: 10 });
    });

    it('two identical calls and a turnover at once are one debit, whichever came first', async () => {
      await period(100);
      const next = () =>
        credits.resetForPeriod({
          userId,
          serviceId,
          newBalance: 50,
          resetsAt: new Date(Date.now() + 1e9),
          orderId: randomUUID(),
        });

      const [a, b] = await Promise.all([
        consume({ amount: 10, idempotencyKey: 'call-1' }),
        consume({ amount: 10, idempotencyKey: 'call-1' }),
        next(),
      ]);

      expect([a, b].filter((r: any) => r.replayed)).toHaveLength(1);
      expect(await rows('consume')).toEqual([expect.objectContaining({ amount: -10 })]);
      expect(await periodSeq()).toBe(2);
      const after = await state();
      // Charged before the turnover: 90 expired. After it: 10 of the new 50.
      expect([
        { period: 50, total: 50, granted: 60, used: 10 },
        { period: 40, total: 40, granted: 50, used: 10 },
      ]).toContainEqual(after);
    });

    it('a keyed hold asked for again after the turnover is in progress, and still ends with its own period', async () => {
      await period(100);
      const key = await hold(60, 'held-call');
      await period(50);

      // The retry neither takes a second hold nor moves the hold into the new period.
      expect(
        await credits.consume({ userId, serviceId, amount: 60, hold: true, idempotencyKey: key }),
      ).toMatchObject({ success: false, pending: true });
      expect(await rows('hold')).toEqual([
        expect.objectContaining({
          amount: -60,
          metadata: expect.objectContaining({ heldInPeriod: 1 }),
        }),
      ]);
      expect(await state()).toEqual({ period: 50, total: 50, granted: 110, used: 60 });

      expect(await release(key)).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
      expect(await rows('expired')).toEqual([expect.objectContaining({ amount: -60 })]);

      // The key is free again, and its next hold is of the period that is running.
      await hold(20, key);
      expect((await rows('hold'))[0].metadata).toMatchObject({ heldInPeriod: 2 });
      expect(await release(key)).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
    });

    it('a keyed hold settled after the turnover: the retry of its call is a replay of the charge', async () => {
      await period(100);
      const key = await hold(60, 'held-call');
      await period(50);
      expect(await settle(key, 20)).toEqual({ period: 50, total: 50, granted: 70, used: 20 });

      // The retry sends what the call sent: a hold of 60. It is compared by
      // what was held, and answered as the charge the hold became.
      expect(
        await credits.consume({ userId, serviceId, amount: 60, hold: true, idempotencyKey: key }),
      ).toMatchObject({ success: true, replayed: true, remainingBalance: 50 });
      expect(await state()).toEqual({ period: 50, total: 50, granted: 70, used: 20 });
      expect(await rows('consume')).toEqual([expect.objectContaining({ amount: -20 })]);
    });
  });
});
