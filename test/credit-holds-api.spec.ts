import { randomUUID } from 'crypto';
import { HttpException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { CreditsService } from '../src/credits/credits.service';
import { CreditHoldsService } from '../src/credits/credit-holds.service';
import { MeteringService } from '../src/credits/metering.service';
import { OutboxService } from '../src/outbox/outbox.service';
import { PaymentOrchestratorService } from '../src/payment-orchestrator/payment-orchestrator.service';

/**
 * /v1/credits/holds against the real database: reserve before an LLM call,
 * settle by what it used, give back what it did not.
 *
 * The properties that keep it from losing or minting credits: parallel holds
 * never take more than the balance (the row lock serialises them); a hold is
 * settled or released once, whatever is retried; a settle never charges more
 * than was held; an expired hold goes back by itself and cannot be settled
 * after; and one service never sees or moves another's holds.
 */
const URL =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@localhost:5433/inite_billing_test?schema=billing';

describe('credit holds API (integration)', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: URL } } });
  const outbox = new OutboxService(prisma as any);
  const metering = new MeteringService(
    prisma as any,
    { get: () => undefined } as any,
    { notify: jest.fn() } as any,
  );
  const credits = new CreditsService(prisma as any, metering, outbox);
  const holds = new CreditHoldsService(prisma as any, credits, metering);

  let serviceId: string;
  let otherServiceId: string;
  let featureCode: string;
  let userId: string;

  beforeAll(async () => {
    const tag = randomUUID().slice(0, 8);
    const [a, b] = await Promise.all(
      ['a', 'b'].map((x) =>
        prisma.service.create({
          data: { code: `holds-${x}-${tag}`, name: 'Holds', apiKey: `test-${randomUUID()}` },
        }),
      ),
    );
    serviceId = a.id;
    otherServiceId = b.id;
    featureCode = `edu.test.${tag}`;
    await prisma.meteredFeature.create({
      data: {
        code: featureCode,
        name: 'Tutor chat (test)',
        serviceId,
        unit: 'tokens',
        creditsPerUnit: 0.01,
        tierRates: { haiku: 0.001, opus: 0.05 },
      },
    });
  });
  beforeEach(() => {
    userId = `org:${randomUUID()}`;
  });
  afterAll(async () => {
    const ids = [serviceId, otherServiceId];
    await prisma.outboxEvent.deleteMany({ where: { serviceId: { in: ids } } });
    await prisma.creditBalance.deleteMany({ where: { serviceId: { in: ids } } });
    await prisma.paymentIntent.deleteMany({
      where: { order: { price: { product: { serviceId: { in: ids } } } } },
    });
    await prisma.order.deleteMany({ where: { price: { product: { serviceId: { in: ids } } } } });
    await prisma.price.deleteMany({ where: { product: { serviceId: { in: ids } } } });
    await prisma.product.deleteMany({ where: { serviceId: { in: ids } } });
    await prisma.meteredFeature.deleteMany({ where: { code: featureCode } });
    await prisma.service.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  });

  const fund = (n: number, sid = serviceId) =>
    credits.grant({
      reference: `t:${randomUUID()}`,
      userId,
      serviceId: sid,
      amount: n,
      source: { source: 'pack' },
    });
  /** The ledger identities hold whatever happened. */
  const ledger = async () => {
    const b = await prisma.creditBalance.findFirstOrThrow({ where: { userId, serviceId } });
    expect(b.balance).toBe(b.totalGranted - b.totalUsed);
    const sum = await prisma.creditUsage.aggregate({
      where: { creditBalanceId: b.id },
      _sum: { amount: true },
    });
    expect(sum._sum.amount ?? 0).toBe(b.balance);
    return holds.balance(serviceId, userId);
  };
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      if (e instanceof HttpException) {
        return { status: e.getStatus(), code: (e.getResponse() as any).code };
      }
      throw e;
    }
    throw new Error('expected a refusal');
  };
  const hold = (over: Record<string, unknown> = {}) =>
    holds.create({
      serviceId,
      userId,
      featureCode,
      units: 1000,
      idempotencyKey: randomUUID(),
      ...over,
    } as any);

  it('holds, then settles by what was used and gives the rest back', async () => {
    await fund(100);
    const h = await hold({ metadata: { actorUserId: 'did:key:z6MkTeacher', courseId: 'c-1' } });
    expect(h).toMatchObject({ status: 'held', amount: 10, balanceAfterHold: 90 });
    expect(new Date(h.expiresAt).getTime()).toBeGreaterThan(Date.now() + 290_000);
    expect(await ledger()).toMatchObject({ balance: 100, held: 10, available: 90 });

    const s = await holds.settle(serviceId, h.holdId, { units: 400 });
    expect(s).toEqual({ holdId: h.holdId, usageId: h.holdId, charged: 4, released: 6 });
    expect(await ledger()).toMatchObject({ balance: 96, held: 0, available: 96 });

    // A retried settle is the same answer, whatever it says.
    expect(await holds.settle(serviceId, h.holdId, { units: 1000 })).toMatchObject({
      charged: 4,
      released: 6,
      replayed: true,
    });
    const usage = await metering.getUsageByActor({ userId, serviceId });
    expect(usage).toEqual([
      { actorUserId: 'did:key:z6MkTeacher', totalCredits: 4, totalUnits: 400, eventCount: 1 },
    ]);
  });

  it('never takes more than the balance, however many holds race for it', async () => {
    await fund(10);
    const results = await Promise.allSettled(
      Array.from({ length: 25 }, () =>
        hold({ featureCode: undefined, units: undefined, amount: 1 }),
      ),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter(
      (r) => r.status === 'rejected' && (r.reason as HttpException).getStatus?.() === 402,
    );
    expect(ok).toHaveLength(10);
    expect(refused).toHaveLength(15);
    expect(await ledger()).toMatchObject({ balance: 10, held: 10, available: 0 });
  });

  it('refuses a hold the balance cannot cover with 402 INSUFFICIENT_CREDITS', async () => {
    await fund(5);
    expect(await code(hold())).toEqual({ status: 402, code: 'INSUFFICIENT_CREDITS' });
    expect(await ledger()).toMatchObject({ balance: 5, held: 0, available: 5 });
  });

  it('one hold per key: a retried create returns it, concurrent or not', async () => {
    await fund(100);
    const key = randomUUID();
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => hold({ idempotencyKey: key })));
    expect(new Set([a.holdId, b.holdId, c.holdId]).size).toBe(1);
    expect(await ledger()).toMatchObject({ held: 10, available: 90 });
  });

  it('refuses a key that is sent again for a different hold with 409 idempotency_key_reused', async () => {
    await fund(100);
    const key = randomUUID();
    const first = await hold({ idempotencyKey: key });
    const other = await holds
      .create({ serviceId, userId, idempotencyKey: key, amount: 25 })
      .catch((e) => e);
    expect(other).toBeInstanceOf(HttpException);
    expect(other.getStatus()).toBe(409);
    expect(other.getResponse()).toMatchObject({ code: 'idempotency_key_reused' });
    // Nothing more was held, and the first hold is still the one under the key.
    expect(await ledger()).toMatchObject({ held: 10, available: 90 });
    expect((await hold({ idempotencyKey: key })).holdId).toBe(first.holdId);
    // After the hold ended too: settled for less, the key still stands for what was held.
    await holds.settle(serviceId, first.holdId, { amount: 4 });
    expect((await hold({ idempotencyKey: key })).holdId).toBe(first.holdId);
    await expect(
      holds.create({ serviceId, userId, idempotencyKey: key, amount: 4 }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('never settles for more than was held: capped, no overage', async () => {
    await fund(100);
    const h = await hold();
    expect(await holds.settle(serviceId, h.holdId, { units: 5000 })).toMatchObject({
      charged: 10,
      released: 0,
      capped: true,
    });
    expect(await ledger()).toMatchObject({ balance: 90, held: 0 });
  });

  it('settles at the tier actually used', async () => {
    await fund(100);
    const h = await hold({ modelTier: 'opus' });
    expect(h.amount).toBe(50);
    const s = await holds.settle(serviceId, h.holdId, { units: 1000, modelTier: 'haiku' });
    expect(s).toMatchObject({ charged: 1, released: 49 });
    expect(await ledger()).toMatchObject({ balance: 99 });
  });

  it('releases once; a released hold cannot be settled, a settled one not released', async () => {
    await fund(100);
    const key = randomUUID();
    const h = await hold({ idempotencyKey: key });
    expect(await holds.release(serviceId, h.holdId)).toEqual({
      holdId: h.holdId,
      status: 'released',
      released: 10,
    });
    expect(await holds.release(serviceId, h.holdId)).toMatchObject({
      replayed: true,
      released: 10,
    });
    expect(await code(holds.settle(serviceId, h.holdId, {}))).toEqual({
      status: 409,
      code: 'HOLD_RELEASED',
    });
    // The key stays the released hold's: a retried create does not hold again.
    expect(await hold({ idempotencyKey: key })).toMatchObject({
      holdId: h.holdId,
      status: 'released',
      replayed: true,
    });
    expect(await ledger()).toMatchObject({ balance: 100, held: 0, available: 100 });

    const s = await hold();
    await holds.settle(serviceId, s.holdId, {});
    expect(await code(holds.release(serviceId, s.holdId))).toEqual({
      status: 409,
      code: 'HOLD_SETTLED',
    });
    expect(await ledger()).toMatchObject({ balance: 90 });
  });

  it('a settle racing a release: exactly one of them wins', async () => {
    await fund(100);
    const h = await hold();
    const [s, r] = await Promise.allSettled([
      holds.settle(serviceId, h.holdId, { units: 500 }),
      holds.release(serviceId, h.holdId),
    ]);
    expect([s.status, r.status].filter((x) => x === 'fulfilled')).toHaveLength(1);
    const after = await ledger();
    expect([95, 100]).toContain(after.balance);
    expect(after.held).toBe(0);
  });

  it('gives an expired hold back by itself, and refuses to settle it', async () => {
    await fund(100);
    const h = await hold();
    const swept = await hold();
    await prisma.$executeRaw`
      UPDATE billing.credit_usages
      SET metadata = jsonb_set(metadata, '{holdExpiresAt}', to_jsonb((now() - interval '1 second')::text))
      WHERE id IN (${h.holdId}::uuid, ${swept.holdId}::uuid)`;

    expect(await code(holds.settle(serviceId, h.holdId, {}))).toEqual({
      status: 409,
      code: 'HOLD_EXPIRED',
    });
    expect(await holds.releaseExpired()).toBeGreaterThanOrEqual(1);
    expect(await holds.get(serviceId, swept.holdId)).toMatchObject({
      status: 'expired',
      released: 10,
    });
    expect(await ledger()).toMatchObject({ balance: 100, held: 0, available: 100 });
  });

  it("is not swept by the gateway's stale-hold age: its own TTL decides", async () => {
    await fund(100);
    const h = await hold({ ttlSeconds: 3600 });
    await prisma.creditUsage.update({
      where: { id: h.holdId },
      data: { createdAt: new Date(Date.now() - 30 * 60_000) },
    });
    await credits.releaseStaleHolds(60_000, 10_000);
    expect(await holds.get(serviceId, h.holdId)).toMatchObject({ status: 'held' });
  });

  it("does not show or move another service's hold, or another service's balance", async () => {
    await fund(100);
    await fund(50, otherServiceId);
    const h = await hold();
    for (const call of [
      holds.get(otherServiceId, h.holdId),
      holds.settle(otherServiceId, h.holdId, {}),
      holds.release(otherServiceId, h.holdId),
    ]) {
      expect(await code(call)).toEqual({ status: 404, code: 'HOLD_NOT_FOUND' });
    }
    expect(await holds.balance(otherServiceId, userId)).toMatchObject({
      balance: 50,
      held: 0,
      available: 50,
    });
    expect(await ledger()).toMatchObject({ held: 10, available: 90 });
  });

  it('keeps reserved metadata keys out of the caller’s hands', async () => {
    await fund(100);
    const h = await hold({ metadata: { heldFromPeriod: 999, held: 1, actorUserId: 'x' } });
    const row = await prisma.creditUsage.findUniqueOrThrow({ where: { id: h.holdId } });
    expect(row.metadata).toMatchObject({ heldFromPeriod: 0, held: 10, actorUserId: 'x' });
  });

  describe('an organisation buys a credit pack (top-up)', () => {
    const quiet: any = new Proxy({}, { get: () => jest.fn().mockResolvedValue(undefined) });
    const orchestrator: any = Object.create(PaymentOrchestratorService.prototype);
    Object.assign(orchestrator, {
      prisma,
      outboxService: outbox,
      creditsService: credits,
      funnelService: quiet,
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      handleAffiliateCommission: jest.fn(),
    });

    it('the paid pack is the org’s credits with the selling service, and holds can spend them', async () => {
      const code = `pack-${randomUUID()}`;
      const product = await prisma.product.create({
        data: { code, name: code, moduleScope: 'x', type: 'one_time' as any, serviceId },
      });
      const price = await prisma.price.create({
        data: {
          productId: product.id,
          code,
          currency: 'BRL',
          amount: 50,
          metadata: { credits: 1000 },
        },
      });
      const order = await prisma.order.create({
        data: {
          userId,
          priceId: price.id,
          mode: 'PAYMENT' as any,
          status: 'open',
          amount: 50,
          currency: 'BRL',
          // What the selling service says about who bought it for the org.
          metadata: { purchaserUserId: 'did:key:z6MkOwner' },
          externalId: `o-${randomUUID()}`,
        },
      });
      const intent = await prisma.paymentIntent.create({
        data: {
          orderId: order.id,
          rail: 'STRIPE',
          status: 'opened',
          providerIntentId: `i-${randomUUID()}`,
          amount: 50,
          currency: 'BRL',
          snapshot: {},
        },
      });
      await orchestrator.applyStateTransition(intent.id, 'paid');

      expect(await ledger()).toMatchObject({ balance: 1000, available: 1000 });
      const paid = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
      expect(paid.metadata).toMatchObject({ purchaserUserId: 'did:key:z6MkOwner' });
      expect(await hold()).toMatchObject({ balanceAfterHold: 990 });
    });
  });
});
