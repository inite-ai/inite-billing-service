import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { CreditsService } from '../src/credits/credits.service';
import { OutboxService } from '../src/outbox/outbox.service';

/**
 * What a key, an order or a reference stands for in the ledger, against the
 * real database: one movement of credits, on one balance, on the terms it was
 * first made with.
 */
const URL =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@localhost:5433/inite_billing_test?schema=billing';

describe('credit ledger idempotency (integration)', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: URL } } });
  const outbox = new OutboxService(prisma as any);
  const credits = new CreditsService(prisma as any, undefined, outbox);

  let serviceA: string;
  let serviceB: string;
  let userId: string;

  const rows = (serviceId: string, type?: string) =>
    prisma.creditUsage.findMany({
      where: { userId, creditBalance: { serviceId }, ...(type ? { type } : {}) },
      orderBy: { createdAt: 'asc' },
    });
  const balanceOf = async (serviceId: string) =>
    (await prisma.creditBalance.findFirst({ where: { userId, serviceId } }))!;

  beforeAll(async () => {
    const tag = randomUUID().slice(0, 8);
    const make = (n: string) =>
      prisma.service.create({
        data: { code: `li-${n}-${tag}`, name: `Ledger idempotency ${n}`, apiKey: randomUUID() },
      });
    serviceA = (await make('a')).id;
    serviceB = (await make('b')).id;
  });
  beforeEach(async () => {
    userId = `u-${randomUUID()}`;
    await credits.grant({ userId, serviceId: serviceA, amount: 100, orderId: randomUUID() });
    await credits.grant({ userId, serviceId: serviceB, amount: 100, orderId: randomUUID() });
  });
  afterAll(async () => {
    const serviceId = { in: [serviceA, serviceB] };
    await prisma.outboxEvent.deleteMany({ where: { serviceId } });
    await prisma.creditBalance.deleteMany({ where: { serviceId } });
    await prisma.service.deleteMany({ where: { id: serviceId } });
    await prisma.$disconnect();
  });

  describe('a key belongs to one balance', () => {
    it("is not a replay under another service: that service's call is not reported as paid", async () => {
      const first = await credits.consume({
        userId,
        serviceId: serviceA,
        amount: 10,
        idempotencyKey: 'k1',
      });
      expect(first).toMatchObject({ success: true, remainingBalance: 90 });

      const other = await credits.consume({
        userId,
        serviceId: serviceB,
        amount: 10,
        idempotencyKey: 'k1',
      });
      expect(other.success).toBe(false);
      expect(other.replayed).toBeUndefined();
      expect(other.conflict).toBe(true);
      // Nothing of the other service's charge is handed over.
      expect(other.earlier).toBeUndefined();
      expect(other.remainingBalance).toBe(100);
      expect((await balanceOf(serviceB)).balance).toBe(100);
      expect(await rows(serviceB, 'consume')).toHaveLength(0);
    });

    it('is still a replay under the service it was used in', async () => {
      const input = { userId, serviceId: serviceA, amount: 10, idempotencyKey: 'k2' };
      await credits.consume(input);
      const again = await credits.consume(input);
      expect(again).toMatchObject({ success: true, replayed: true, remainingBalance: 90 });
      expect(await rows(serviceA, 'consume')).toHaveLength(1);
    });

    it('chargeByKey can be asked for one service only', async () => {
      await credits.consume({ userId, serviceId: serviceA, amount: 10, idempotencyKey: 'k3' });
      expect(await credits.chargeByKey(userId, 'k3')).toMatchObject({ amount: 10 });
      expect(await credits.chargeByKey(userId, 'k3', { serviceId: serviceA })).toMatchObject({
        amount: 10,
      });
      expect(await credits.chargeByKey(userId, 'k3', { serviceId: serviceB })).toBeNull();
    });
  });

  describe('a key stands for the terms it was first used with', () => {
    it('refuses the same key for another amount, and charges nothing', async () => {
      await credits.consume({ userId, serviceId: serviceA, amount: 10, idempotencyKey: 't1' });
      const other = await credits.consume({
        userId,
        serviceId: serviceA,
        amount: 25,
        idempotencyKey: 't1',
      });
      expect(other).toMatchObject({ success: false, conflict: true, remainingBalance: 90 });
      expect(other.replayed).toBeUndefined();
      expect(other.earlier).toMatchObject({ amount: 10 });
      expect((await balanceOf(serviceA)).balance).toBe(90);
    });

    it('lets a hold that was settled for less be replayed on the terms it was taken with', async () => {
      const input = { userId, serviceId: serviceA, amount: 30, idempotencyKey: 't2', hold: true };
      await credits.consume(input);
      await credits.settleHold({ userId, idempotencyKey: 't2', amount: 12 });
      const again = await credits.consume(input);
      expect(again).toMatchObject({ success: true, replayed: true, remainingBalance: 88 });
      const other = await credits.consume({ ...input, amount: 31 });
      expect(other).toMatchObject({ success: false, conflict: true });
    });

    it('still reports an open hold as in progress', async () => {
      const input = { userId, serviceId: serviceA, amount: 30, idempotencyKey: 't3', hold: true };
      await credits.consume(input);
      expect(await credits.consume(input)).toMatchObject({ success: false, pending: true });
    });
  });

  describe('a grant is made once per order or reference', () => {
    it('refuses a grant that names neither', async () => {
      await expect(
        credits.grant({ userId, serviceId: serviceA, amount: 50 } as any),
      ).rejects.toThrow(/orderId or a reference/);
      await expect(
        credits.resetForPeriod({
          userId,
          serviceId: serviceA,
          newBalance: 50,
          resetsAt: new Date(Date.now() + 86_400_000),
        } as any),
      ).rejects.toThrow(/orderId or a reference/);
      expect((await balanceOf(serviceA)).balance).toBe(100);
    });

    it('grants once under a reference, however often it is asked', async () => {
      const grant = { userId, serviceId: serviceA, amount: 50, reference: `trial:${randomUUID()}` };
      await credits.grant(grant);
      const again = await credits.grant(grant);
      expect(again.balance).toBe(150);
      expect(again.totalGranted).toBe(150);
      expect(await rows(serviceA, 'grant')).toHaveLength(2);
    });

    it('starts a period once under a reference', async () => {
      const reset = {
        userId,
        serviceId: serviceA,
        newBalance: 40,
        resetsAt: new Date(Date.now() + 86_400_000),
        reference: `period:${randomUUID()}`,
      };
      await credits.resetForPeriod(reset);
      await credits.consume({ userId, serviceId: serviceA, amount: 5 });
      const again = await credits.resetForPeriod(reset);
      // A second run would have expired the 35 left and granted 40 again.
      expect(again.balance).toBe(135);
      expect(again.periodBalance).toBe(35);
      expect(await rows(serviceA, 'reset')).toHaveLength(0);
    });

    it('keeps two references apart, and the same reference on two balances', async () => {
      const reference = `bonus:${randomUUID()}`;
      await credits.grant({ userId, serviceId: serviceA, amount: 5, reference });
      await credits.grant({ userId, serviceId: serviceA, amount: 5, reference: `${reference}:2` });
      await credits.grant({ userId, serviceId: serviceB, amount: 5, reference });
      expect((await balanceOf(serviceA)).balance).toBe(110);
      expect((await balanceOf(serviceB)).balance).toBe(105);
    });
  });

  describe('a revocation without a grant row is made once per order', () => {
    it('takes the credits back once', async () => {
      const orderId = randomUUID();
      const revoke = { userId, serviceId: serviceA, amount: 30, orderId };
      await credits.revokeGrant(revoke);
      const again = await credits.revokeGrant(revoke);
      expect(again.balance).toBe(70);
      expect(again.totalGranted).toBe(70);
      expect(await rows(serviceA, 'purchase_reversal')).toHaveLength(1);
    });

    it('does not stand in the way of revoking a grant row of the same order', async () => {
      const orderId = randomUUID();
      await credits.grant({ userId, serviceId: serviceA, amount: 20, orderId });
      await credits.revokeGrant({ userId, serviceId: serviceA, amount: 5, orderId });
      const grant = (await rows(serviceA, 'grant')).find((g) => g.orderId === orderId)!;
      const revoke = {
        userId,
        serviceId: serviceA,
        amount: grant.amount,
        orderId,
        grant: { id: grant.id, metadata: grant.metadata },
      };
      await credits.revokeGrant(revoke);
      const again = await credits.revokeGrant(revoke);
      expect(again.balance).toBe(95);
      expect(await rows(serviceA, 'purchase_reversal')).toHaveLength(2);
    });
  });
});
