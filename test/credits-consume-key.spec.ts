import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { ArgumentMetadata, BadRequestException, ForbiddenException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { RequestUser } from '../src/auth/decorators/user.decorator';
import { publicApiValidation } from '../src/common/pipes/public-api-validation.pipe';
import { consumeKey, CreditsController } from '../src/credits/credits.controller';
import { CreditsService } from '../src/credits/credits.service';
import { ConsumeCreditsDto } from '../src/credits/dto/credits.dto';
import { OutboxService } from '../src/outbox/outbox.service';

/**
 * POST /v1/credits/consume takes an optional `idempotencyKey`.
 *
 * The ledger charged once per key already, for the callers inside billing
 * (holds, the MCP tool and gateway). The REST body had no such field, and the
 * validation of a public route drops what it does not know: a key sent with
 * the call was thrown away, and a call repeated after a timeout was a second
 * debit (10 credits asked for once, 20 taken).
 *
 * Against the real database, through the controller. After every step:
 * balance = totalGranted - totalUsed = the sum of the rows.
 */
const URL =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@localhost:5433/inite_billing_test?schema=billing';

describe('POST /v1/credits/consume: one charge per idempotencyKey (integration)', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: URL } } });
  const outbox = new OutboxService(prisma as any);
  const credits = new CreditsService(prisma as any, undefined, outbox);
  const controller = new CreditsController(credits, {} as any);

  let serviceId: string;
  let otherServiceId: string;
  let userId: string;

  beforeAll(async () => {
    const tag = randomUUID().slice(0, 8);
    const make = (n: string) =>
      prisma.service.create({
        data: {
          code: `cck-${n}-${tag}`,
          name: `Consume key ${n}`,
          apiKey: `test-${randomUUID()}`,
        },
      });
    serviceId = (await make('a')).id;
    otherServiceId = (await make('b')).id;
  });
  beforeEach(() => {
    userId = randomUUID();
  });
  afterAll(async () => {
    const ids = { in: [serviceId, otherServiceId] };
    await prisma.outboxEvent.deleteMany({ where: { serviceId: ids } });
    await prisma.creditBalance.deleteMany({ where: { serviceId: ids } });
    await prisma.service.deleteMany({ where: { id: ids } });
    await prisma.$disconnect();
  });

  const service = (id: string): RequestUser => ({
    userId: 'svc',
    roles: [],
    isService: true,
    serviceId: id,
  });
  const person = (): RequestUser => ({ userId, roles: [] });

  /** The balance with a service, with the identities checked on the way. */
  const state = async (service_ = serviceId) => {
    const b = await prisma.creditBalance.findFirstOrThrow({
      where: { userId, serviceId: service_ },
    });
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
    return { total: b.balance, granted: b.totalGranted, used: b.totalUsed };
  };
  const charges = (service_ = serviceId) =>
    prisma.creditUsage.findMany({
      where: { userId, creditBalance: { serviceId: service_ }, type: { in: ['consume', 'hold'] } },
      orderBy: { createdAt: 'asc' },
    });
  const pack = (n: number, service_ = serviceId) =>
    credits.grant({
      userId,
      serviceId: service_,
      amount: n,
      orderId: randomUUID(),
      source: { source: 'pack' },
    });
  const consume = (body: Partial<ConsumeCreditsDto>, caller: RequestUser = service(serviceId)) =>
    controller.consumeCredits(caller, { userId, ...body } as ConsumeCreditsDto);
  const refusal = async (p: Promise<unknown>) => {
    const e: any = await p.then(
      () => null,
      (err) => err,
    );
    expect(e).not.toBeNull();
    return { status: e.getStatus(), ...e.getResponse() };
  };

  it('the same key and the same charge twice is one debit and a replay', async () => {
    await pack(100);

    const first = await consume({ amount: 10, idempotencyKey: 'call-1' });
    expect(first).toEqual({ success: true, remainingBalance: 90 });
    expect(await state()).toEqual({ total: 90, granted: 100, used: 10 });

    const again = await consume({ amount: 10, idempotencyKey: 'call-1' });
    // The answer of a replay: what the first call said, and `replayed`.
    expect(again).toEqual({ success: true, remainingBalance: 90, replayed: true });
    expect(await state()).toEqual({ total: 90, granted: 100, used: 10 });
    expect(await charges()).toHaveLength(1);
  });

  it('the key is stored behind the caller and the balance, not as it was sent', async () => {
    await pack(100);
    await consume({ amount: 10, idempotencyKey: 'call-1' });
    const [row] = await charges();
    expect(row.idempotencyKey).toBe(`consume:svc:${serviceId}:call-1`);
    expect(consumeKey({}, undefined, 'k')).toBe('consume:usr:platform:k');
    // The longest key a caller may send fits the column behind its prefix.
    expect(consumeKey({ isService: true }, serviceId, 'k'.repeat(200)).length).toBeLessThan(256);
  });

  it('without a key every call is a charge, as before', async () => {
    await pack(100);
    expect(await consume({ amount: 10 })).toEqual({ success: true, remainingBalance: 90 });
    expect(await consume({ amount: 10 })).toEqual({ success: true, remainingBalance: 80 });
    expect(await state()).toEqual({ total: 80, granted: 100, used: 20 });
    expect((await charges()).map((r) => r.idempotencyKey)).toEqual([null, null]);
  });

  it('the same key for another amount is 409 idempotency_key_reused and nothing moves', async () => {
    await pack(100);
    await consume({ amount: 10, idempotencyKey: 'call-1' });

    const refused = await refusal(consume({ amount: 25, idempotencyKey: 'call-1' }));
    expect(refused).toMatchObject({ status: 409, code: 'idempotency_key_reused' });
    // Nothing of the charge the key paid for is in the refusal.
    expect(refused).not.toHaveProperty('earlier');
    expect(refused).not.toHaveProperty('remainingBalance');
    expect(await state()).toEqual({ total: 90, granted: 100, used: 10 });
    expect(await charges()).toHaveLength(1);
  });

  it('a call refused for want of credits keeps no key: the retry after a top-up is charged', async () => {
    await pack(5);

    const short = await consume({ amount: 10, idempotencyKey: 'call-1' });
    expect(short).toEqual({ success: false, remainingBalance: 5, error: 'Insufficient credits' });
    expect(await charges()).toHaveLength(0);
    expect(await state()).toEqual({ total: 5, granted: 5, used: 0 });

    await pack(20);
    expect(await consume({ amount: 10, idempotencyKey: 'call-1' })).toEqual({
      success: true,
      remainingBalance: 15,
    });
    expect(await consume({ amount: 10, idempotencyKey: 'call-1' })).toEqual({
      success: true,
      remainingBalance: 15,
      replayed: true,
    });
    expect(await state()).toEqual({ total: 15, granted: 25, used: 10 });
  });

  it('two identical calls at once are one debit', async () => {
    await pack(100);

    const answers = await Promise.all(
      Array.from({ length: 6 }, () => consume({ amount: 10, idempotencyKey: 'call-1' })),
    );

    expect(answers.every((a) => a.success && a.remainingBalance === 90)).toBe(true);
    expect(answers.filter((a) => !a.replayed)).toHaveLength(1);
    expect(await state()).toEqual({ total: 90, granted: 100, used: 10 });
    expect(await charges()).toHaveLength(1);
  });

  it("one service's key says nothing to another service and replays nothing there", async () => {
    await pack(100);
    await pack(100, otherServiceId);
    await consume({ amount: 10, idempotencyKey: 'call-1' });

    // The same key from the other service is its own first charge: not a
    // replay that lets it through unpaid, and not a 409 that tells it the
    // key is in use elsewhere.
    const other = await consume({ amount: 10, idempotencyKey: 'call-1' }, service(otherServiceId));
    expect(other).toEqual({ success: true, remainingBalance: 90 });
    // Other terms there change nothing here.
    const refused = await refusal(
      consume({ amount: 30, idempotencyKey: 'call-1' }, service(otherServiceId)),
    );
    expect(refused).toMatchObject({ status: 409, code: 'idempotency_key_reused' });

    expect(await state()).toEqual({ total: 90, granted: 100, used: 10 });
    expect(await state(otherServiceId)).toEqual({ total: 90, granted: 100, used: 10 });
    // A service names its scope by its key, not by the body.
    const steered = await consume(
      { amount: 10, idempotencyKey: 'call-1', serviceId },
      service(otherServiceId),
    );
    expect(steered).toMatchObject({ replayed: true, remainingBalance: 90 });
    expect(await state()).toEqual({ total: 90, granted: 100, used: 10 });
  });

  it("a person's token charges nothing, with a service's key or without one", async () => {
    await pack(100);
    await consume({ amount: 10, idempotencyKey: 'call-1' });

    for (const body of [
      { amount: 10, idempotencyKey: 'call-1', serviceId },
      { amount: 10, serviceId },
      { amount: 10 },
    ]) {
      await expect(consume(body, person())).rejects.toBeInstanceOf(ForbiddenException);
    }
    expect((await charges()).map((r) => r.idempotencyKey)).toEqual([
      `consume:svc:${serviceId}:call-1`,
    ]);
    expect(await state()).toEqual({ total: 90, granted: 100, used: 10 });
  });

  it("a key shaped like a hold's, a grant's or a gateway's cannot reach that row", async () => {
    await pack(100);
    const holdKey = `hold:${serviceId}:job-1`;
    const held = await credits.consume({
      userId,
      serviceId,
      amount: 40,
      hold: true,
      idempotencyKey: holdKey,
    });
    expect(held).toMatchObject({ success: true, remainingBalance: 60 });
    const granted = await credits.grant({
      userId,
      serviceId,
      amount: 7,
      reference: 'bonus-1',
      source: { source: 'pack' },
    });
    const grantRow = await prisma.creditUsage.findFirstOrThrow({
      where: { creditBalanceId: granted.id, idempotencyKey: { startsWith: 'grant:' } },
    });

    // The hold's own stored key, sent by the service that took it: a charge
    // of its own, not "in progress" and not a replay of the hold.
    for (const key of [holdKey, 'job-1', grantRow.idempotencyKey!]) {
      const r = await consume({ amount: 1, idempotencyKey: key });
      expect(r).toMatchObject({ success: true });
      expect(r).not.toHaveProperty('replayed');
      expect(r).not.toHaveProperty('pending');
    }
    expect(await state()).toEqual({ total: 64, granted: 107, used: 43 });
    // The hold is still open, and still found by its key.
    expect(await credits.releaseHold({ userId, idempotencyKey: holdKey })).toBe(true);
    expect(await state()).toEqual({ total: 104, granted: 107, used: 3 });
  });

  it('the ledger: one key sent at once for two balances of a customer is one debit and a refusal', async () => {
    // Not reachable from the route, whose keys name their balance. The unique
    // index on (user, key) is what stands between the two locks: its refusal
    // is answered as a key already used, not as a failed call.
    await pack(100);
    await pack(100, otherServiceId);
    const key = `raw-${randomUUID()}`;

    const answers = await Promise.all(
      [serviceId, otherServiceId, serviceId, otherServiceId].map((s) =>
        credits.consume({ userId, serviceId: s, amount: 10, idempotencyKey: key }),
      ),
    );

    expect(answers.filter((a) => a.success && !a.replayed)).toHaveLength(1);
    expect(answers.filter((a) => a.conflict)).toHaveLength(2);
    const a = await state();
    const b = await state(otherServiceId);
    expect(a.used + b.used).toBe(10);
    expect(a.total + b.total).toBe(190);
  });
});

describe('ConsumeCreditsDto: idempotencyKey', () => {
  const meta: ArgumentMetadata = { type: 'body', metatype: ConsumeCreditsDto };
  const base = { userId: '550e8400-e29b-41d4-a716-446655440000', amount: 5 };
  const check = (body: Record<string, unknown>) => publicApiValidation().transform(body, meta);

  it('is optional', async () => {
    const out = await check(base);
    expect(out.idempotencyKey).toBeUndefined();
  });

  it('is kept when sent: the public pipe drops a field the DTO does not declare', async () => {
    const out = await check({ ...base, idempotencyKey: 'msg_01:retry-2.a' });
    expect(out.idempotencyKey).toBe('msg_01:retry-2.a');
    expect((await check({ ...base, idempotencyKey: 'k'.repeat(200) })).idempotencyKey).toHaveLength(
      200,
    );
  });

  it.each([
    ['empty', ''],
    ['longer than 200', 'k'.repeat(201)],
    ['with a space', 'a b'],
    ['with a slash', 'a/b'],
    ['not a string', 42],
    ['an object', { key: 'a' }],
  ])('is refused when %s', async (_name, idempotencyKey) => {
    await expect(check({ ...base, idempotencyKey })).rejects.toBeInstanceOf(BadRequestException);
  });
});
