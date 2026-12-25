import { randomUUID } from 'crypto';
import { BadRequestException, HttpException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { CreditsService } from '../src/credits/credits.service';
import { OutboxService } from '../src/outbox/outbox.service';

/**
 * Three rules of the credit ledger that were written apart, held together
 * against the real database:
 *
 * - a key, an order or a reference stands for one movement of credits;
 * - an operator's debit burns what was granted (`totalGranted`), never reads
 *   as usage, and is refused when the balance does not cover it;
 * - what expires is written down: per grant at a turnover, as `expired` when
 *   a hold outlives its period, a mark of zero when everything was held, and
 *   a charge of nothing leaves no row.
 *
 * After every step: balance = totalGranted - totalUsed = the sum of the rows.
 */
const URL =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@localhost:5433/inite_billing_test?schema=billing';

describe('credit ledger: idempotency, operator debits and expiry together (integration)', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: URL } } });
  const outbox = new OutboxService(prisma as any);
  const credits = new CreditsService(prisma as any, undefined, outbox);

  let serviceId: string;
  let otherServiceId: string;
  let userId: string;

  beforeAll(async () => {
    const tag = randomUUID().slice(0, 8);
    const make = (n: string) =>
      prisma.service.create({
        data: {
          code: `clc-${n}-${tag}`,
          name: `Credit ledger composition ${n}`,
          apiKey: `test-${randomUUID()}`,
        },
      });
    serviceId = (await make('a')).id;
    otherServiceId = (await make('b')).id;
  });
  beforeEach(() => {
    userId = `u-${randomUUID()}`;
  });
  afterAll(async () => {
    const ids = { in: [serviceId, otherServiceId] };
    await prisma.outboxEvent.deleteMany({ where: { serviceId: ids } });
    await prisma.creditBalance.deleteMany({ where: { serviceId: ids } });
    await prisma.service.deleteMany({ where: { id: ids } });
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
  const rows = async (type: string) =>
    prisma.creditUsage.findMany({
      where: { userId, creditBalance: { serviceId }, type },
      orderBy: { createdAt: 'asc' },
    });
  const allRows = () => prisma.creditUsage.count({ where: { userId } });
  const period = (n: number, by: { orderId?: string; reference?: string } = {}) =>
    credits.resetForPeriod({
      userId,
      serviceId,
      newBalance: n,
      resetsAt: new Date(Date.now() + 1e9),
      ...(by.orderId || by.reference ? by : { orderId: randomUUID() }),
      source: { source: 'subscription', periodEnd: new Date(Date.now() + 1e9) },
    });
  const pack = (n: number, service = serviceId) =>
    credits.grant({
      userId,
      serviceId: service,
      amount: n,
      orderId: randomUUID(),
      source: { source: 'pack' },
    });
  const spend = (n: number) => credits.consume({ userId, serviceId, amount: n });
  const hold = (n: number, key = `k-${randomUUID()}`) =>
    credits.consume({ userId, serviceId, amount: n, hold: true, idempotencyKey: key }).then((r) => {
      expect(r).toMatchObject({ success: true });
      expect(r.replayed).toBeUndefined();
      return key;
    });
  const burn = (n: number) =>
    credits.adminAdjust({ userId, serviceId, amount: -n, description: 'correction' });
  const grantOf = (orderId: string) =>
    prisma.creditUsage.findFirstOrThrow({ where: { orderId, type: 'grant' } });

  describe('a period started twice', () => {
    it('by its order: the replay expires nothing again and grants nothing again', async () => {
      const first = randomUUID();
      const next = randomUUID();
      await period(100, { orderId: first });
      await spend(30);
      await tick();
      await period(50, { orderId: next });
      expect(await state()).toEqual({ period: 50, purchased: 0, total: 50, granted: 80, used: 30 });
      await spend(5);

      // The renewal again, then the one before it again.
      await period(50, { orderId: next });
      await period(100, { orderId: first });

      expect(await state()).toEqual({ period: 45, purchased: 0, total: 45, granted: 80, used: 35 });
      expect(await rows('reset')).toEqual([
        expect.objectContaining({
          amount: -70,
          orderId: next,
          metadata: expect.objectContaining({ expiredGrantId: (await grantOf(first)).id }),
        }),
      ]);
      expect(await rows('grant')).toHaveLength(2);
    });

    it('by its reference: the same', async () => {
      const first = `period:${randomUUID()}`;
      const next = `period:${randomUUID()}`;
      await period(100, { reference: first });
      await tick();
      await period(50, { reference: next });
      await period(50, { reference: next });
      await period(100, { reference: first });
      expect(await state()).toEqual({ period: 50, purchased: 0, total: 50, granted: 50, used: 0 });
      expect(await rows('reset')).toHaveLength(1);
      expect(await rows('grant')).toHaveLength(2);
    });

    it('with every period credit held: one mark of the turnover, however often it is asked', async () => {
      const first = randomUUID();
      const next = randomUUID();
      await period(100, { orderId: first });
      const key = await hold(100);
      await tick();
      // Twice at once and once more after.
      await Promise.all([period(50, { orderId: next }), period(50, { orderId: next })]);
      await period(50, { orderId: next });
      expect(await rows('reset')).toEqual([expect.objectContaining({ amount: 0, orderId: next })]);
      expect(await state()).toEqual({
        period: 50,
        purchased: 0,
        total: 50,
        granted: 150,
        used: 100,
      });

      // The hold ends in the new period: what it kept expired, once.
      expect(await credits.releaseHold({ userId, idempotencyKey: key })).toBe(true);
      await period(50, { orderId: next });
      expect(await state()).toEqual({ period: 50, purchased: 0, total: 50, granted: 50, used: 0 });
      expect(await rows('reset')).toHaveLength(1);
      expect(await rows('expired')).toEqual([
        expect.objectContaining({
          amount: -100,
          metadata: expect.objectContaining({ expiredGrantId: (await grantOf(first)).id }),
        }),
      ]);
      expect(await rows('grant')).toHaveLength(2);
    });

    it('a trial granted by reference is found by the expiry and is not granted again after it', async () => {
      const trial = {
        userId,
        serviceId,
        amount: 100,
        bucket: 'period' as const,
        reference: `trial:${randomUUID()}`,
      };
      await credits.grant(trial);
      await spend(20);
      await tick();
      const next = randomUUID();
      await period(50, { orderId: next });
      await credits.grant(trial);
      expect(await state()).toEqual({ period: 50, purchased: 0, total: 50, granted: 70, used: 20 });
      const [trialRow] = await rows('grant');
      expect(await rows('reset')).toEqual([
        expect.objectContaining({
          amount: -80,
          metadata: expect.objectContaining({ expiredGrantId: trialRow.id }),
        }),
      ]);
      expect(await rows('grant')).toHaveLength(2);
    });
  });

  describe('a hold that expired with its period, asked for again under its key', () => {
    const outlived = async () => {
      await period(100);
      const key = await hold(40);
      await tick();
      await period(50);
      await tick();
      return key;
    };

    it('released and kept: a retry is that hold, and nothing expires twice', async () => {
      const key = await outlived();
      const who = { userId, idempotencyKey: key };
      expect(await credits.releaseHold({ ...who, keep: { reason: 'released' } })).toBe(true);
      const ended = await state();
      expect(ended).toEqual({ period: 50, purchased: 0, total: 50, granted: 50, used: 0 });

      expect(await credits.releaseHold({ ...who, keep: { reason: 'released' } })).toBe(false);
      expect(await credits.releaseHold(who)).toBe(false);
      expect(await credits.settleHold(who)).toBe(false);
      expect(await credits.settleHold({ ...who, amount: 10 })).toBe(false);
      const asked = { userId, serviceId, hold: true, idempotencyKey: key };
      expect(await credits.consume({ ...asked, amount: 40 })).toMatchObject({
        success: true,
        replayed: true,
        remainingBalance: 50,
      });
      // The key for another hold is not a retry.
      expect(await credits.consume({ ...asked, amount: 41 })).toMatchObject({
        success: false,
        conflict: true,
        remainingBalance: 50,
      });

      expect(await state()).toEqual(ended);
      expect(await rows('expired')).toEqual([expect.objectContaining({ amount: -40 })]);
      expect(await rows('hold')).toEqual([]);
    });

    it('settled for less: a retry is that charge, and nothing expires twice', async () => {
      const key = await outlived();
      const who = { userId, idempotencyKey: key };
      expect(await credits.settleHold({ ...who, amount: 15 })).toBe(true);
      const ended = await state();
      expect(ended).toEqual({ period: 50, purchased: 0, total: 50, granted: 65, used: 15 });

      expect(await credits.settleHold({ ...who, amount: 15 })).toBe(false);
      expect(await credits.releaseHold(who)).toBe(false);
      const asked = { userId, serviceId, hold: true, idempotencyKey: key };
      expect(await credits.consume({ ...asked, amount: 40 })).toMatchObject({
        success: true,
        replayed: true,
        remainingBalance: 50,
      });
      expect(await credits.consume({ ...asked, amount: 15 })).toMatchObject({
        success: false,
        conflict: true,
      });

      expect(await state()).toEqual(ended);
      expect(await rows('expired')).toEqual([expect.objectContaining({ amount: -25 })]);
    });

    it('released and forgotten: its key is free, and the new hold is of the new period', async () => {
      const key = await outlived();
      const who = { userId, idempotencyKey: key };
      expect(await credits.releaseHold(who)).toBe(true);
      expect(await state()).toEqual({ period: 50, purchased: 0, total: 50, granted: 50, used: 0 });

      await hold(40, key);
      expect(await state()).toEqual({ period: 10, purchased: 0, total: 10, granted: 50, used: 40 });
      // No turnover since this hold was taken: all of it goes back.
      expect(await credits.releaseHold(who)).toBe(true);
      expect(await state()).toEqual({ period: 50, purchased: 0, total: 50, granted: 50, used: 0 });
      expect(await rows('expired')).toEqual([expect.objectContaining({ amount: -40 })]);
    });
  });

  describe('a charge of nothing and its key', () => {
    it('asked twice under one key is the same answer twice, and leaves nothing', async () => {
      await pack(10);
      const zero = { userId, serviceId, amount: 0, idempotencyKey: `k-${randomUUID()}` };
      const before = await allRows();
      const first = await credits.consume(zero);
      const again = await credits.consume(zero);
      expect(first).toEqual({ success: true, remainingBalance: 10 });
      expect(again).toEqual(first);
      expect(await allRows()).toBe(before);
      expect(
        await prisma.creditUsage.findFirst({ where: { idempotencyKey: zero.idempotencyKey } }),
      ).toBeNull();
      expect(await state()).toMatchObject({ total: 10, used: 0 });
    });

    it('under a key that paid for something is another request: refused, nothing moves', async () => {
      await pack(10);
      const key = `k-${randomUUID()}`;
      await credits.consume({ userId, serviceId, amount: 4, idempotencyKey: key });
      const zero = await credits.consume({ userId, serviceId, amount: 0, idempotencyKey: key });
      expect(zero).toMatchObject({
        success: false,
        conflict: true,
        remainingBalance: 6,
        earlier: { amount: 4 },
      });
      expect(zero.replayed).toBeUndefined();
      // The charge itself is still answered as the charge it was.
      expect(
        await credits.consume({ userId, serviceId, amount: 4, idempotencyKey: key }),
      ).toMatchObject({ success: true, replayed: true, remainingBalance: 6 });
      expect(await rows('consume')).toHaveLength(1);
      expect(await state()).toMatchObject({ total: 6, used: 4 });
    });

    it("under a key another service's balance holds is refused, and tells nothing of that charge", async () => {
      await pack(10);
      await pack(10, otherServiceId);
      const key = `k-${randomUUID()}`;
      await credits.consume({
        userId,
        serviceId: otherServiceId,
        amount: 4,
        idempotencyKey: key,
      });
      const zero = await credits.consume({ userId, serviceId, amount: 0, idempotencyKey: key });
      expect(zero).toMatchObject({ success: false, conflict: true, remainingBalance: 10 });
      expect(zero.earlier).toBeUndefined();
      expect(await rows('consume')).toEqual([]);
      expect(await state()).toMatchObject({ total: 10, used: 0 });
    });

    it('a row of zero written before rows of zero were dropped still answers its retry', async () => {
      const { id } = await pack(10);
      const key = `k-${randomUUID()}`;
      await prisma.creditUsage.create({
        data: {
          creditBalanceId: id,
          userId,
          amount: 0,
          type: 'consume',
          description: 'Credits consumed',
          idempotencyKey: key,
          metadata: {},
        },
      });
      expect(
        await credits.consume({ userId, serviceId, amount: 0, idempotencyKey: key }),
      ).toMatchObject({ success: true, replayed: true, remainingBalance: 10 });
      expect(
        await credits.consume({ userId, serviceId, amount: 3, idempotencyKey: key }),
      ).toMatchObject({ success: false, conflict: true, remainingBalance: 10 });
      expect(await rows('consume')).toHaveLength(1);
      expect(await state()).toMatchObject({ total: 10, used: 0 });
    });

    it('under the key of an open hold is a call in progress', async () => {
      await pack(10);
      const key = await hold(5);
      expect(
        await credits.consume({ userId, serviceId, amount: 0, idempotencyKey: key }),
      ).toMatchObject({ success: false, pending: true, remainingBalance: 5 });
      expect(await state()).toMatchObject({ total: 5, used: 5 });
    });

    it('a fraction under a key that paid is a bad request before it is anything else', async () => {
      await pack(10);
      const key = `k-${randomUUID()}`;
      await credits.consume({ userId, serviceId, amount: 4, idempotencyKey: key });
      for (const amount of [4.5, 0.5, NaN]) {
        await expect(
          credits.consume({ userId, serviceId, amount, idempotencyKey: key }),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(await rows('consume')).toHaveLength(1);
      expect(await state()).toMatchObject({ total: 6, used: 4 });
    });
  });

  describe("an operator's debit and what expires", () => {
    it('what was burned out of the period does not expire with it', async () => {
      const first = randomUUID();
      const next = randomUUID();
      await period(100, { orderId: first });
      await burn(30);
      expect(await state()).toEqual({ period: 70, purchased: 0, total: 70, granted: 70, used: 0 });
      await tick();
      await period(50, { orderId: next });
      await period(50, { orderId: next });
      expect(await state()).toEqual({ period: 50, purchased: 0, total: 50, granted: 50, used: 0 });
      expect(await rows('reset')).toEqual([
        expect.objectContaining({
          amount: -70,
          metadata: expect.objectContaining({ expiredGrantId: (await grantOf(first)).id }),
        }),
      ]);
    });

    it('purchased credits are burned first, and only the period that is left expires', async () => {
      await pack(40);
      await period(100);
      await burn(60);
      expect(await state()).toEqual({ period: 80, purchased: 0, total: 80, granted: 80, used: 0 });
      await tick();
      await period(50);
      expect(await state()).toEqual({ period: 50, purchased: 0, total: 50, granted: 50, used: 0 });
      expect(await rows('reset')).toEqual([expect.objectContaining({ amount: -80 })]);
    });

    it('held credits cannot be burned, and expire with their hold as if nothing was burned', async () => {
      const first = randomUUID();
      await period(100, { orderId: first });
      const key = await hold(60);
      const before = await state();
      expect(before).toEqual({ period: 40, purchased: 0, total: 40, granted: 100, used: 60 });

      const refused = await burn(41).catch((e) => e);
      expect(refused).toBeInstanceOf(HttpException);
      expect(refused.getStatus()).toBe(409);
      expect(refused.getResponse()).toMatchObject({
        code: 'adjust_exceeds_balance',
        balance: 40,
        requested: -41,
      });
      expect(await state()).toEqual(before);

      await burn(40);
      expect(await state()).toEqual({ period: 0, purchased: 0, total: 0, granted: 60, used: 60 });
      await tick();
      // Nothing is left to expire, but the hold has to learn its period ended.
      await period(50);
      expect(await rows('reset')).toEqual([expect.objectContaining({ amount: 0 })]);
      expect(await state()).toEqual({
        period: 50,
        purchased: 0,
        total: 50,
        granted: 110,
        used: 60,
      });
      await tick();
      expect(await credits.releaseHold({ userId, idempotencyKey: key })).toBe(true);
      expect(await state()).toEqual({ period: 50, purchased: 0, total: 50, granted: 50, used: 0 });
      expect(await rows('expired')).toEqual([
        expect.objectContaining({
          amount: -60,
          metadata: expect.objectContaining({ expiredGrantId: (await grantOf(first)).id }),
        }),
      ]);
      expect(await rows('admin_adjust')).toEqual([expect.objectContaining({ amount: -40 })]);
    });

    it('a burn of the new period and the end of an old hold leave what was granted at what was used', async () => {
      await period(100);
      const key = await hold(100);
      await tick();
      await period(50);
      await burn(50);
      expect(await state()).toEqual({ period: 0, purchased: 0, total: 0, granted: 100, used: 100 });
      await tick();
      expect(await credits.settleHold({ userId, idempotencyKey: key, amount: 30 })).toBe(true);
      expect(await state()).toEqual({ period: 0, purchased: 0, total: 0, granted: 30, used: 30 });
      expect(await rows('expired')).toEqual([expect.objectContaining({ amount: -70 })]);
      // Nothing is left: one more credit is more than the balance.
      await expect(burn(1)).rejects.toMatchObject({ status: 409 });
    });
  });
});
