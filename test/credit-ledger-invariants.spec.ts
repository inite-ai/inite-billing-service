import { randomUUID } from 'crypto';
import { BadRequestException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { CreditsService } from '../src/credits/credits.service';
import { MeteringService } from '../src/credits/metering.service';
import { OutboxService } from '../src/outbox/outbox.service';

/**
 * The identities of the credit ledger, against the real database, after every
 * step of the sequences that used to break them:
 *
 *   balance = totalGranted - totalUsed
 *   balance = the sum of the balance's ledger rows
 *   0 <= periodBalance <= balance, where nothing is in debt
 *
 * What broke them: a hold that ended after its period had turned over took
 * the expired credits out of `totalUsed` and out of the ledger rows without
 * taking them out of `totalGranted` or writing where they went; a turnover
 * that found every period credit held left no trace and the hold's credits
 * went into the next period; two period grants in one period had all of the
 * expiry stamped on the later one.
 */
const URL =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@localhost:5433/inite_billing_test?schema=billing';

describe('credit ledger invariants (integration)', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: URL } } });
  const outbox = new OutboxService(prisma as any);
  const credits = new CreditsService(prisma as any, undefined, outbox);

  let serviceId: string;
  let userId: string;

  beforeAll(async () => {
    const tag = randomUUID().slice(0, 8);
    const service = await prisma.service.create({
      data: {
        code: `cli-${tag}`,
        name: 'Credit ledger invariants',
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
    await prisma.service.delete({ where: { id: serviceId } });
    await prisma.$disconnect();
  });

  /** Rows are told apart by when they were written: keep the steps apart. */
  const tick = () => new Promise((r) => setTimeout(r, 5));

  /** The balance, with the identities checked on the way. */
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
    if (b.balance >= 0 && b.periodBalance >= 0) {
      expect(b.periodBalance).toBeLessThanOrEqual(b.balance);
    }
    return {
      period: b.periodBalance,
      purchased: b.balance - b.periodBalance,
      total: b.balance,
      granted: b.totalGranted,
      used: b.totalUsed,
    };
  };
  const rows = async (type: string) =>
    prisma.creditUsage.findMany({
      where: { userId, creditBalance: { serviceId }, type },
      orderBy: { createdAt: 'asc' },
    });
  const period = (n: number, orderId = randomUUID()) =>
    credits.resetForPeriod({
      userId,
      serviceId,
      newBalance: n,
      resetsAt: new Date(Date.now() + 1e9),
      orderId,
      source: { source: 'subscription', periodEnd: new Date(Date.now() + 1e9) },
    });
  const more = (n: number, orderId = randomUUID()) =>
    credits.grant({ userId, serviceId, amount: n, bucket: 'period', orderId });
  const pack = (n: number, orderId = randomUUID()) =>
    credits.grant({ userId, serviceId, amount: n, orderId, source: { source: 'pack' } });
  const spend = (n: number) => credits.consume({ userId, serviceId, amount: n });
  const hold = (n: number, key = `k-${randomUUID()}`) =>
    credits.consume({ userId, serviceId, amount: n, hold: true, idempotencyKey: key }).then((r) => {
      expect(r.success).toBe(true);
      return key;
    });
  const grantOf = (orderId: string) =>
    prisma.creditUsage.findFirstOrThrow({ where: { orderId, type: 'grant' } });
  const revoke = async (orderId: string) => {
    const grant = await grantOf(orderId);
    return credits.revokeGrant({ userId, serviceId, amount: grant.amount, orderId, grant });
  };

  describe('a hold that ends after its period turned over', () => {
    type End = 'release' | 'release-keep' | 'settle-less' | 'settle-nothing' | 'settle-full';
    const end = async (how: End, key: string, less = 0) => {
      const who = { userId, idempotencyKey: key };
      if (how === 'release') return credits.releaseHold(who);
      if (how === 'release-keep')
        return credits.releaseHold({ ...who, keep: { reason: 'released' } });
      if (how === 'settle-less') return credits.settleHold({ ...who, amount: less });
      if (how === 'settle-nothing') return credits.settleHold({ ...who, amount: 0 });
      return credits.settleHold(who);
    };

    /**
     * 100 of the period, a hold of 40 out of it, the period turns over (60
     * expire), the hold ends. Of the 40 held, what the charge did not use
     * expired with the period: it comes back to nobody.
     */
    it.each<[End, number, { used: number; expired: number }]>([
      ['release', 0, { used: 0, expired: 40 }],
      ['release-keep', 0, { used: 0, expired: 40 }],
      ['settle-less', 15, { used: 15, expired: 25 }],
      ['settle-nothing', 0, { used: 0, expired: 40 }],
      ['settle-full', 0, { used: 40, expired: 0 }],
    ])('taken from period credits: %s', async (how, less, want) => {
      const first = randomUUID();
      await period(100, first);
      await state();
      const key = await hold(40);
      expect(await state()).toMatchObject({ period: 60, purchased: 0, used: 40 });
      await period(50);
      expect(await state()).toMatchObject({ period: 50, purchased: 0, total: 50 });

      expect(await end(how, key, less)).toBe(true);

      // The new period is whole whatever became of the old one's hold.
      expect(await state()).toEqual({
        period: 50,
        purchased: 0,
        total: 50,
        granted: 50 + want.used,
        used: want.used,
      });
      const expired = await rows('expired');
      expect(expired.reduce((sum, r) => sum - r.amount, 0)).toBe(want.expired);
      if (want.expired > 0) {
        expect(expired).toHaveLength(1);
        expect(expired[0].metadata).toMatchObject({ expiredGrantId: (await grantOf(first)).id });
      }
    });

    /** A hold out of purchased credits has nothing to do with the period. */
    it.each<[End, number, { purchased: number; used: number }]>([
      ['release', 0, { purchased: 100, used: 0 }],
      ['release-keep', 0, { purchased: 100, used: 0 }],
      ['settle-less', 15, { purchased: 85, used: 15 }],
      ['settle-nothing', 0, { purchased: 100, used: 0 }],
      ['settle-full', 0, { purchased: 60, used: 40 }],
    ])('taken from purchased credits: %s', async (how, less, want) => {
      await pack(100);
      await state();
      const key = await hold(40);
      expect(await state()).toMatchObject({ period: 0, purchased: 60 });
      await period(50);
      await state();
      await spend(10);
      await state();
      await period(50);
      expect(await state()).toMatchObject({ period: 50, purchased: 60 });

      expect(await end(how, key, less)).toBe(true);

      expect(await state()).toMatchObject({
        period: 50,
        purchased: want.purchased,
        used: want.used + 10,
      });
      expect(await rows('expired')).toEqual([]);
    });

    /**
     * 30 of the period and 100 purchased; a hold of 50 takes the 30 and 20
     * purchased. 10 more period credits arrive and expire at the turnover. A
     * charge is counted against the period's part of the hold first.
     */
    it.each<[End, number, { purchased: number; used: number; expired: number }]>([
      ['release', 0, { purchased: 100, used: 0, expired: 30 }],
      ['release-keep', 0, { purchased: 100, used: 0, expired: 30 }],
      ['settle-less', 10, { purchased: 100, used: 10, expired: 20 }],
      ['settle-less', 35, { purchased: 95, used: 35, expired: 0 }],
      ['settle-nothing', 0, { purchased: 100, used: 0, expired: 30 }],
      ['settle-full', 0, { purchased: 80, used: 50, expired: 0 }],
    ])('taken from both: %s for %i', async (how, less, want) => {
      await pack(100);
      await period(30);
      await state();
      const key = await hold(50);
      expect(await state()).toMatchObject({ period: 0, purchased: 80, used: 50 });
      await more(10);
      await state();
      await period(60);
      expect(await state()).toMatchObject({ period: 60, purchased: 80 });

      expect(await end(how, key, less)).toBe(true);

      expect(await state()).toMatchObject({
        period: 60,
        purchased: want.purchased,
        total: 60 + want.purchased,
        used: want.used,
      });
      expect((await rows('expired')).reduce((sum, r) => sum - r.amount, 0)).toBe(want.expired);
    });

    it('a kept release says what went back and what expired', async () => {
      await pack(100);
      await period(30);
      const key = await hold(50);
      await more(10);
      await tick();
      await period(60);
      await tick();
      await credits.releaseHold({ userId, idempotencyKey: key, keep: { reason: 'expired' } });
      const [kept] = await rows('release');
      expect(kept).toMatchObject({ amount: 0 });
      expect(kept.metadata).toMatchObject({ held: 50, released: 20, expired: 30 });
      await state();
    });

    it('leaves other open holds alone: the expiry of one is not a turnover for the next', async () => {
      await period(100);
      const old = await hold(40);
      await tick();
      await period(50);
      const fresh = await hold(20);
      await tick();
      await credits.releaseHold({ userId, idempotencyKey: old });
      expect(await state()).toMatchObject({ period: 30, purchased: 0 });
      // Taken from the period that is still running: all of it goes back there.
      await credits.releaseHold({ userId, idempotencyKey: fresh });
      expect(await state()).toMatchObject({ period: 50, purchased: 0, total: 50, used: 0 });
    });

    it('a refund of the old period after the hold ended takes nothing twice', async () => {
      const first = randomUUID();
      await period(100, first);
      const key = await hold(40);
      await tick();
      await period(50);
      await tick();
      await credits.releaseHold({ userId, idempotencyKey: key });
      // All 100 of the first grant expired: 60 at the turnover, 40 with the hold.
      await revoke(first);
      expect(await state()).toMatchObject({ period: 50, purchased: 0, total: 50 });
      expect((await rows('purchase_reversal'))[0]).toMatchObject({ amount: 0 });
    });
  });

  describe('a period that turns over with every period credit held', () => {
    it('is still a turnover for the hold: a release does not fill the new period', async () => {
      await period(40);
      const key = await hold(40);
      expect(await state()).toMatchObject({ period: 0, total: 0, used: 40 });
      await period(50);
      expect(await state()).toMatchObject({ period: 50, total: 50 });

      expect(await credits.releaseHold({ userId, idempotencyKey: key })).toBe(true);

      expect(await state()).toEqual({ period: 50, purchased: 0, total: 50, granted: 50, used: 0 });
      // The marker is a reset of nothing; it names no grant.
      expect(await rows('reset')).toEqual([
        expect.objectContaining({
          amount: 0,
          metadata: expect.objectContaining({ expiredGrantId: null }),
        }),
      ]);
    });

    it('and for a settle for less', async () => {
      await pack(100);
      await period(30);
      const key = await hold(50);
      await tick();
      await period(60);
      await tick();
      expect(await credits.settleHold({ userId, idempotencyKey: key, amount: 10 })).toBe(true);
      // 10 charged out of the period's 30; the other 20 expired, 20 purchased go back.
      expect(await state()).toMatchObject({ period: 60, purchased: 100, used: 10 });
    });

    it('writes no marker when nothing is held and nothing expired', async () => {
      await period(40);
      await spend(40);
      await period(50);
      await state();
      expect(await rows('reset')).toEqual([]);
    });
  });

  describe('two period grants in one period', () => {
    /** 100 by the period and 50 more; 30 spent; the period turns over and 120 expire. */
    const twoGrants = async () => {
      const [a, b] = [randomUUID(), randomUUID()];
      await period(100, a);
      await tick();
      await more(50, b);
      await spend(30);
      expect(await state()).toMatchObject({ period: 120 });
      await tick();
      await period(200);
      expect(await state()).toMatchObject({ period: 200, total: 200, used: 30 });
      return { a, b };
    };

    it('writes the expiry against each grant, the newest first, never more than the grant', async () => {
      const { a, b } = await twoGrants();
      const resets = (await rows('reset')).map((r) => [
        (r.metadata as any).expiredGrantId,
        r.amount,
      ]);
      expect(resets).toHaveLength(2);
      expect(resets).toEqual(
        expect.arrayContaining([
          [(await grantOf(b)).id, -50],
          [(await grantOf(a)).id, -70],
        ]),
      );
    });

    it.each([
      ['the earlier first', true],
      ['the later first', false],
    ])('a refund after the turnover takes only what had not expired: %s', async (_name, early) => {
      const { a, b } = await twoGrants();
      // Of the earlier grant 70 expired and 30 were spent; the later expired whole.
      const takes = async (orderId: string, want: number) => {
        const before = await state();
        await revoke(orderId);
        const after = await state();
        expect(before.total - after.total).toBe(want);
        expect(before.period - after.period).toBe(want);
      };
      if (early) {
        await takes(a, 30);
        await takes(b, 0);
      } else {
        await takes(b, 0);
        await takes(a, 30);
      }
      expect(await state()).toMatchObject({ period: 170, purchased: 0, total: 170 });
    });

    it('does not stamp expiry on a grant that was refunded before the turnover', async () => {
      const [a, b] = [randomUUID(), randomUUID()];
      await period(100, a);
      await tick();
      await more(50, b);
      await revoke(b);
      expect(await state()).toMatchObject({ period: 100 });
      await tick();
      await period(200);
      expect(
        (await rows('reset')).map((r) => [(r.metadata as any).expiredGrantId, r.amount]),
      ).toEqual([[(await grantOf(a)).id, -100]]);
      // All of the first grant expired: its refund has nothing left to take.
      await revoke(a);
      expect(await state()).toMatchObject({ period: 200, total: 200 });
    });

    it('one grant in the period is written as it always was', async () => {
      const a = randomUUID();
      await period(100, a);
      await spend(30);
      const next = randomUUID();
      await period(50, next);
      const grant = await grantOf(a);
      expect(await rows('reset')).toEqual([
        expect.objectContaining({
          amount: -70,
          type: 'reset',
          description: 'Period reset: 70 credits expired',
          orderId: next,
          metadata: expect.objectContaining({ expiredGrantId: grant.id }),
        }),
      ]);
      await state();
    });
  });

  describe('a charge of nothing', () => {
    it('is a success that writes no row and takes no key', async () => {
      await pack(10);
      const key = `k-${randomUUID()}`;
      expect(await credits.consume({ userId, serviceId, amount: 0, idempotencyKey: key })).toEqual({
        success: true,
        remainingBalance: 10,
      });
      expect(await rows('consume')).toEqual([]);
      // The key is free: the charge that does cost something can use it.
      expect(await credits.consume({ userId, serviceId, amount: 3, idempotencyKey: key })).toEqual({
        success: true,
        remainingBalance: 7,
      });
      expect(await rows('consume')).toHaveLength(1);
      await state();
    });

    it('is a success for a customer with no balance at all', async () => {
      expect(await credits.consume({ userId, serviceId, amount: 0 })).toEqual({
        success: true,
        remainingBalance: 0,
      });
      expect(await prisma.creditBalance.findFirst({ where: { userId, serviceId } })).toBeNull();
    });

    it('under a key that was charged is answered by the key: another charge, so refused', async () => {
      await pack(10);
      const key = `k-${randomUUID()}`;
      await credits.consume({ userId, serviceId, amount: 4, idempotencyKey: key });
      // Not the success of a charge of nothing: the key stands for the charge
      // of 4, and nothing is not what it was used for.
      expect(
        await credits.consume({ userId, serviceId, amount: 0, idempotencyKey: key }),
      ).toMatchObject({ success: false, conflict: true, remainingBalance: 6 });
      expect(await rows('consume')).toHaveLength(1);
      await state();
    });

    it('a hold of nothing keeps its row: it is found by its key', async () => {
      await pack(10);
      const key = await hold(0);
      expect(await rows('hold')).toHaveLength(1);
      expect(await credits.settleHold({ userId, idempotencyKey: key })).toBe(true);
      await state();
    });
  });

  describe('a charge that is not in whole credits', () => {
    it('a fraction of a credit is refused as a bad request, not by the database', async () => {
      await pack(10);
      for (const amount of [1.5, 0.5, NaN, Infinity]) {
        await expect(credits.consume({ userId, serviceId, amount })).rejects.toBeInstanceOf(
          BadRequestException,
        );
        await expect(
          credits.consume({ userId, serviceId, amount, hold: true, idempotencyKey: randomUUID() }),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(await state()).toMatchObject({ total: 10, used: 0 });
    });

    it('a fraction of a unit is refused as a bad request, not by the database', async () => {
      const code = `f-${randomUUID().slice(0, 8)}`;
      const feature = await prisma.meteredFeature.create({
        data: { code, name: code, unit: 'call', creditsPerUnit: 2 },
      });
      const metering = new MeteringService(
        prisma as any,
        { get: () => undefined } as any,
        undefined as any,
      );
      const metered = new CreditsService(prisma as any, metering, outbox);
      try {
        await pack(10);
        await expect(
          metered.consume({ userId, serviceId, featureCode: code, units: 1.5 }),
        ).rejects.toBeInstanceOf(BadRequestException);
        await expect(metered.creditsFor({ featureCode: code, units: 1.5 })).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(await state()).toMatchObject({ total: 10, used: 0 });
        expect(await metered.consume({ userId, serviceId, featureCode: code, units: 2 })).toEqual(
          expect.objectContaining({ success: true, creditsCharged: 4, remainingBalance: 6 }),
        );
      } finally {
        await prisma.creditUsage.deleteMany({ where: { featureCode: code } });
        await prisma.meteredFeature.delete({ where: { id: feature.id } });
      }
    });
  });
});
