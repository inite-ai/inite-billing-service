import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { CreditsService } from '../src/credits/credits.service';
import { OutboxService } from '../src/outbox/outbox.service';

/**
 * A refund takes back what is left of the grant it refunds, once, against the
 * real database:
 *
 * - what an operator burned of the grant left the balance with the debit and
 *   is not taken again by the refund;
 * - what a hold is keeping of the grant is taken by the refund, and the end of
 *   the hold neither hands it back to be spent nor takes it a second time:
 *   a refund and the end of a hold leave the same balance in either order.
 *
 * After every step: balance = totalGranted - totalUsed = the sum of the rows.
 */
const URL =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@localhost:5433/inite_billing_test?schema=billing';

describe('credit ledger: a refund after a burn, and with a hold open (integration)', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: URL } } });
  const outbox = new OutboxService(prisma as any);
  const credits = new CreditsService(prisma as any, undefined, outbox);

  let serviceId: string;
  let userId: string;

  beforeAll(async () => {
    const service = await prisma.service.create({
      data: {
        code: `cbr-${randomUUID().slice(0, 8)}`,
        name: 'Credit ledger burn and refund',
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

  /** Rows are told apart by when they were written: keep the steps apart. */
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
      orderBy: { createdAt: 'asc' },
    });
  const grantOf = (orderId: string) =>
    prisma.creditUsage.findFirstOrThrow({ where: { orderId, type: 'grant' } });

  /** Each of these answers the order that paid, to refund it by. */
  const pack = async (n: number) => {
    const orderId = randomUUID();
    await credits.grant({ userId, serviceId, amount: n, orderId, source: { source: 'pack' } });
    await state();
    return orderId;
  };
  const topUpPeriod = async (n: number) => {
    const orderId = randomUUID();
    await credits.grant({ userId, serviceId, amount: n, orderId, bucket: 'period' });
    await state();
    return orderId;
  };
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
  const spend = async (n: number) => {
    expect(await credits.consume({ userId, serviceId, amount: n })).toMatchObject({
      success: true,
    });
    await state();
  };
  const hold = async (n: number) => {
    const key = `k-${randomUUID()}`;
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
  const burnedBy = async () =>
    (await rows('admin_adjust')).map((r) => (r.metadata as any)?.burnedGrants ?? null);

  describe("a refund of a grant an operator's debit burned part of", () => {
    it('takes what is left of the grant, not the burned credits a second time', async () => {
      const order = await pack(100);
      expect(await adjust(-60)).toEqual({ period: 0, total: 40, granted: 40, used: 0 });
      expect(await burnedBy()).toEqual([[{ grantId: (await grantOf(order)).id, amount: 60 }]]);

      // It was -60: the 60 burned were taken again.
      expect(await refund(order)).toEqual({ period: 0, total: 0, granted: 0, used: 0 });
      expect(await rows('purchase_reversal')).toEqual([expect.objectContaining({ amount: -40 })]);

      // The refund again takes nothing more.
      expect(await refund(order)).toEqual({ period: 0, total: 0, granted: 0, used: 0 });
      expect(await rows('purchase_reversal')).toHaveLength(1);
    });

    it('a grant burned whole is refunded for nothing', async () => {
      const order = await pack(100);
      await adjust(-100);
      expect(await refund(order)).toEqual({ period: 0, total: 0, granted: 0, used: 0 });
      expect(await rows('purchase_reversal')).toEqual([expect.objectContaining({ amount: 0 })]);
    });

    it('the newest credits are burned first: what is left on a balance is its newest', async () => {
      const older = await pack(100);
      const newer = await pack(30);
      expect(await adjust(-50)).toMatchObject({ total: 80, granted: 80 });
      expect(await burnedBy()).toEqual([
        [
          { grantId: (await grantOf(newer)).id, amount: 30 },
          { grantId: (await grantOf(older)).id, amount: 20 },
        ],
      ]);
      expect(await refund(newer)).toMatchObject({ total: 80, granted: 80 });
      expect(await refund(older)).toEqual({ period: 0, total: 0, granted: 0, used: 0 });
    });

    it('two debits of one grant are both counted', async () => {
      const order = await pack(100);
      await adjust(-30);
      await adjust(-20);
      expect(await refund(order)).toEqual({ period: 0, total: 0, granted: 0, used: 0 });
      expect(await rows('purchase_reversal')).toEqual([expect.objectContaining({ amount: -50 })]);
    });

    it('spent credits are still owed: the burn is of what was left', async () => {
      const order = await pack(100);
      await spend(70);
      await adjust(-30);
      // 70 were used and are refunded: a debt of 70, as before a burn existed.
      expect(await refund(order)).toEqual({ period: 0, total: -70, granted: 0, used: 70 });
    });

    it('purchased credits first, then the period: each refund takes the rest of its own', async () => {
      const bought = await pack(40);
      const subscription = await period(100);
      expect(await adjust(-60)).toEqual({ period: 80, total: 80, granted: 80, used: 0 });
      expect(await burnedBy()).toEqual([
        [
          { grantId: (await grantOf(bought)).id, amount: 40 },
          { grantId: (await grantOf(subscription)).id, amount: 20 },
        ],
      ]);
      expect(await refund(bought)).toEqual({ period: 80, total: 80, granted: 80, used: 0 });
      expect(await refund(subscription)).toEqual({ period: 0, total: 0, granted: 0, used: 0 });
    });

    it('credits an operator minted are burned like purchased ones, newest first', async () => {
      const order = await pack(100);
      await adjust(50);
      expect(await adjust(-50)).toMatchObject({ total: 100, granted: 100 });
      const minted = (await rows('admin_adjust'))[0];
      expect(await burnedBy()).toEqual([null, [{ grantId: minted.id, amount: 50 }]]);
      // The debit undid the mint; the pack is whole and is refunded whole.
      expect(await refund(order)).toEqual({ period: 0, total: 0, granted: 0, used: 0 });
    });

    it('minted before the grant: the debit burns the grant, and the mint stays', async () => {
      await adjust(50);
      const order = await pack(100);
      await adjust(-50);
      expect(await refund(order)).toEqual({ period: 0, total: 50, granted: 50, used: 0 });
    });

    it('burned, then expired: nothing of the grant is left for its refund', async () => {
      const first = await period(100);
      await adjust(-30);
      await tick();
      await period(50);
      expect(await rows('reset')).toEqual([expect.objectContaining({ amount: -70 })]);
      expect(await refund(first)).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
      expect(await rows('purchase_reversal')).toEqual([expect.objectContaining({ amount: 0 })]);
    });

    it('what expires of a period is named for the grants the burn left credits of', async () => {
      const first = await period(100);
      const topUp = await topUpPeriod(50);
      // The top-up whole, and 70 of the first grant.
      await adjust(-120);
      await tick();
      await period(50);
      expect(await rows('reset')).toEqual([
        expect.objectContaining({
          amount: -30,
          metadata: expect.objectContaining({ expiredGrantId: (await grantOf(first)).id }),
        }),
      ]);
      expect(await refund(topUp)).toMatchObject({ period: 50, total: 50 });
      expect(await refund(first)).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
    });

    it('a debit written before debits named their grants is refunded as it was', async () => {
      const order = await pack(100);
      await adjust(-60);
      const [debit] = await rows('admin_adjust');
      await prisma.creditUsage.update({ where: { id: debit.id }, data: { metadata: {} } });
      // Nothing says whose credits it burned: the refund takes the whole grant,
      // as it did, and the pre-deploy query of this change finds such rows.
      const grant = await grantOf(order);
      const after = await credits.revokeGrant({
        userId,
        serviceId,
        amount: 100,
        orderId: order,
        grant: { id: grant.id, metadata: grant.metadata },
      });
      expect(after).toMatchObject({ balance: -60, totalGranted: -60, totalUsed: 0 });
    });
  });

  describe('a refund while a hold is open', () => {
    /** The same steps on a fresh customer with the hold ended before the refund. */
    const otherOrder = async (run: (endFirst: boolean) => Promise<unknown>) => {
      const refundFirst = await run(false);
      userId = `u-${randomUUID()}`;
      expect(await run(true)).toEqual(refundFirst);
      return refundFirst;
    };

    it('purchased credits: the refund takes the held credits, the release leaves nothing', async () => {
      const final = await otherOrder(async (endFirst) => {
        const order = await pack(100);
        const key = await hold(30);
        if (endFirst) await release(key);
        const refunded = await refund(order);
        if (endFirst) return refunded;
        expect(refunded).toEqual({ period: 0, total: -30, granted: 0, used: 30 });
        return release(key);
      });
      expect(final).toEqual({ period: 0, total: 0, granted: 0, used: 0 });
    });

    it('settled for less: what was used of the refunded grant is owed, the rest is not given', async () => {
      const final = await otherOrder(async (endFirst) => {
        const order = await pack(100);
        const key = await hold(30);
        if (endFirst) await settle(key, 10);
        const refunded = await refund(order);
        return endFirst ? refunded : settle(key, 10);
      });
      expect(final).toEqual({ period: 0, total: -10, granted: 0, used: 10 });
    });

    it('period credits in their own period: the same', async () => {
      const final = await otherOrder(async (endFirst) => {
        const order = await period(100);
        const key = await hold(30);
        if (endFirst) await release(key);
        const refunded = await refund(order);
        if (endFirst) return refunded;
        expect(refunded).toEqual({ period: -30, total: -30, granted: 0, used: 30 });
        return release(key);
      });
      expect(final).toEqual({ period: 0, total: 0, granted: 0, used: 0 });
    });

    it('refunded after its period ended: the held credits are not taken a second time from the new period', async () => {
      const final = await otherOrder(async (endFirst) => {
        const order = await period(100);
        const key = await hold(30);
        await tick();
        await period(50);
        if (endFirst) await release(key);
        const refunded = await refund(order);
        if (endFirst) return refunded;
        // The refund took the 30 held out of the new period, for now.
        expect(refunded).toEqual({ period: 20, total: 20, granted: 50, used: 30 });
        // It was 20 for good: the hold's end expired the same 30 again.
        const released = await release(key);
        expect(await rows('expired')).toEqual([]);
        return released;
      });
      expect(final).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
    });

    it('refunded after its period ended, settled for less: the charge is owed, the rest is not', async () => {
      const final = await otherOrder(async (endFirst) => {
        const order = await period(100);
        const key = await hold(30);
        await tick();
        await period(50);
        if (endFirst) await settle(key, 10);
        const refunded = await refund(order);
        return endFirst ? refunded : settle(key, 10);
      });
      expect(final).toEqual({ period: 40, total: 40, granted: 50, used: 10 });
    });

    it('refunded before its period ended: the debt the new period settled is given back', async () => {
      const final = await otherOrder(async (endFirst) => {
        const order = await period(100);
        const key = await hold(30);
        if (endFirst) await release(key);
        await refund(order);
        await tick();
        expect(await period(50)).toBeTruthy();
        if (endFirst) return state();
        expect(await state()).toEqual({ period: 20, total: 20, granted: 50, used: 30 });
        expect(await rows('reset')).toEqual([
          expect.objectContaining({
            amount: 0,
            metadata: expect.objectContaining({ expiredGrantId: null, periodDebt: 30 }),
          }),
        ]);
        const released = await release(key);
        expect(await rows('reset')).toEqual([
          expect.objectContaining({
            amount: 0,
            metadata: expect.objectContaining({ expiredGrantId: null, periodDebt: 0 }),
          }),
        ]);
        return released;
      });
      expect(final).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
    });

    it('with spent credits as well: the spent ones stay owed, the held ones come back', async () => {
      const final = await otherOrder(async (endFirst) => {
        const order = await period(100);
        await spend(40);
        const key = await hold(30);
        if (endFirst) await release(key);
        await refund(order);
        await tick();
        await period(50);
        return endFirst ? state() : release(key);
      });
      expect(final).toEqual({ period: 10, total: 10, granted: 50, used: 40 });
    });

    it('a debt smaller than the hold: only the debt comes back, the rest expired at the turnover', async () => {
      const final = await otherOrder(async (endFirst) => {
        const order = await period(100);
        await topUpPeriod(20);
        const key = await hold(30);
        if (endFirst) await release(key);
        // 90 left of the period (120 with the hold); the refund leaves -10.
        await refund(order);
        await tick();
        await period(50);
        if (endFirst) return state();
        expect(await state()).toEqual({ period: 40, total: 40, granted: 70, used: 30 });
        const released = await release(key);
        // The hold kept the top-up's 20 and 10 of the refunded grant: the 20
        // expire with it, as they would have at the turnover.
        expect(await rows('expired')).toEqual([expect.objectContaining({ amount: -20 })]);
        return released;
      });
      expect(final).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
    });

    it('a turnover after the refund that expired less for it: nothing comes back', async () => {
      const final = await otherOrder(async (endFirst) => {
        const order = await period(100);
        const key = await hold(30);
        await tick();
        await period(50);
        if (endFirst) await release(key);
        await refund(order);
        await tick();
        // Refund first: 20 are left to expire here where 50 would have been.
        await period(50);
        return endFirst ? state() : release(key);
      });
      expect(final).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
    });

    it('two holds of a refunded grant claim one debt once', async () => {
      const final = await otherOrder(async (endFirst) => {
        const order = await period(100);
        const first = await hold(30);
        const second = await hold(30);
        if (endFirst) {
          await release(first);
          await release(second);
        }
        await refund(order);
        await tick();
        await period(50);
        if (endFirst) return state();
        expect(await release(first)).toEqual({ period: 20, total: 20, granted: 50, used: 30 });
        return release(second);
      });
      expect(final).toEqual({ period: 50, total: 50, granted: 50, used: 0 });
    });
  });
});
