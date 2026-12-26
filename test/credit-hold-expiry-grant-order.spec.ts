import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { CreditsService } from '../src/credits/credits.service';
import { grantedBeforeHold } from '../src/credits/ledger/arithmetic';
import { OutboxService } from '../src/outbox/outbox.service';

/**
 * A hold that ends after its period turned over lets what it kept expire, and
 * the row that says so names the grant those credits were part of, so that a
 * refund of that grant does not take them a second time. The grant has to be
 * one made before the hold.
 *
 * "Before" used to be asked of the clock: `created_at` earlier than the
 * hold's. The hold's time is read cut to the millisecond and the grant's is
 * compared as stored, so a grant written in the hold's own millisecond was
 * never earlier, and the grant a hold was taken from, a moment after it was
 * made, was left out. The expiry was then named for a grant of the period
 * before, or for none.
 *
 * Now a grant records the period it was made in (`grantedInPeriod`), as a
 * hold does (`heldInPeriod`), and the two numbers decide. The rows here are
 * forced onto one millisecond, in each order, and onto clocks that disagree.
 * Against the real database.
 */
const URL =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@localhost:5433/inite_billing_test?schema=billing';

describe('grantedBeforeHold', () => {
  const at = new Date('2026-11-01T12:00:00.123Z');
  const grant = (period: number | null, createdAt = at) => ({
    createdAt,
    metadata:
      period === null ? { bucket: 'period' } : { bucket: 'period', grantedInPeriod: period },
  });
  const earlier = new Date(at.getTime() - 1);
  const later = new Date(at.getTime() + 1);

  it('goes by the periods when both rows recorded one, whatever the clocks say', () => {
    expect(grantedBeforeHold(grant(1, later), { at, inPeriod: 2 })).toBe(true);
    expect(grantedBeforeHold(grant(3, earlier), { at, inPeriod: 2 })).toBe(false);
  });

  it('goes by time within one period, and the hold’s own millisecond is before it', () => {
    expect(grantedBeforeHold(grant(2, earlier), { at, inPeriod: 2 })).toBe(true);
    expect(grantedBeforeHold(grant(2, at), { at, inPeriod: 2 })).toBe(true);
    expect(grantedBeforeHold(grant(2, later), { at, inPeriod: 2 })).toBe(false);
  });

  it('goes by time alone, as it did, when either row recorded no period', () => {
    expect(grantedBeforeHold(grant(null, earlier), { at, inPeriod: 2 })).toBe(true);
    expect(grantedBeforeHold(grant(null, at), { at, inPeriod: 2 })).toBe(false);
    expect(grantedBeforeHold(grant(1, at), { at, inPeriod: null })).toBe(false);
    expect(grantedBeforeHold(grant(5, earlier), { at, inPeriod: null })).toBe(true);
  });
});

describe('credit holds: which grant an ended hold’s credits expire from (integration)', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: URL } } });
  const outbox = new OutboxService(prisma as any);
  const credits = new CreditsService(prisma as any, undefined, outbox);

  let serviceId: string;
  let userId: string;

  beforeAll(async () => {
    const service = await prisma.service.create({
      data: {
        code: `hgo-${randomUUID().slice(0, 8)}`,
        name: 'Hold expiry and grant order',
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

  /** A period of `n` credits; returns its grant's row. */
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
    return prisma.creditUsage.findFirstOrThrow({ where: { userId, type: 'grant', orderId } });
  };
  const hold = async (n: number) => {
    const key = `k-${randomUUID()}`;
    expect(
      await credits.consume({ userId, serviceId, amount: n, hold: true, idempotencyKey: key }),
    ).toMatchObject({ success: true });
    return key;
  };
  /** What the ended hold's expiry rows say: grant and amount. */
  const expiredFrom = async () =>
    (
      await prisma.creditUsage.findMany({
        where: { userId, creditBalance: { serviceId }, type: 'expired' },
      })
    ).map((row) => [(row.metadata as any).expiredGrantId, row.amount]);
  /** The books still add up. */
  const identities = async () => {
    const b = await prisma.creditBalance.findFirstOrThrow({ where: { userId, serviceId } });
    const sum = await prisma.creditUsage.aggregate({
      where: { creditBalanceId: b.id },
      _sum: { amount: true },
    });
    expect({
      granted_minus_used: b.totalGranted - b.totalUsed,
      rows: sum._sum.amount ?? 0,
    }).toEqual({ granted_minus_used: b.balance, rows: b.balance });
  };

  const AT = '2026-11-01T12:00:00.123Z';
  /** Put a row at `AT` plus so many microseconds. */
  const stamp = async (where: { id: string } | { type: string }, micros: number) => {
    const changed =
      'id' in where
        ? await prisma.$executeRaw`
            UPDATE billing.credit_usages
            SET created_at = ${AT}::timestamptz + (${micros} * interval '1 microsecond')
            WHERE id = ${where.id}::uuid`
        : await prisma.$executeRaw`
            UPDATE billing.credit_usages
            SET created_at = ${AT}::timestamptz + (${micros} * interval '1 microsecond')
            WHERE user_id = ${userId} AND type = ${where.type}`;
    expect(changed).toBe(1);
  };

  // The same instant to the microsecond, and each order within the millisecond.
  const SAME_MILLISECOND = [
    { name: 'the same microsecond', grant: 0, hold: 0 },
    { name: 'the grant stamped first', grant: 200, hold: 500 },
    { name: 'the hold stamped first', grant: 500, hold: 200 },
  ];

  it('records on a grant the period it was made in', async () => {
    const first = await period(100);
    const second = await period(100);
    await credits.grant({ userId, serviceId, amount: 10, bucket: 'period', orderId: randomUUID() });
    const topUp = await prisma.creditUsage.findFirstOrThrow({
      where: { userId, type: 'grant', amount: 10 },
    });
    expect((first.metadata as any).grantedInPeriod).toBe(1);
    expect((second.metadata as any).grantedInPeriod).toBe(2);
    // A top-up of the running period is of that period.
    expect((topUp.metadata as any).grantedInPeriod).toBe(2);
  });

  it.each(SAME_MILLISECOND)(
    'a hold taken in the millisecond of its period’s grant ($name) expires from that grant',
    async (micros) => {
      // An earlier period, all of it expired at the turnover.
      const old = await period(100);
      await stamp({ id: old.id }, -5_000_000);
      // The period the hold is taken in, and the hold right after its grant.
      const own = await period(100);
      const key = await hold(60);
      await stamp({ id: own.id }, micros.grant);
      await stamp({ type: 'hold' }, micros.hold);
      // The period ends with 40 left; the hold keeps 60 of it.
      const next = await period(50);

      expect(await credits.releaseHold({ userId, idempotencyKey: key })).toBe(true);

      // It used to be [[null, -60]]: `own` was not "earlier" than the hold.
      expect(await expiredFrom()).toEqual([[own.id, -60]]);
      expect(next.id).not.toBe(own.id);
      await identities();
    },
  );

  it.each(SAME_MILLISECOND)(
    'a hold never expires from the grant of the period after it ($name)',
    async (micros) => {
      const own = await period(100);
      await stamp({ id: own.id }, -5_000_000);
      const key = await hold(60);
      const next = await period(50);
      await stamp({ id: next.id }, micros.grant);
      await stamp({ type: 'hold' }, micros.hold);

      expect(await credits.releaseHold({ userId, idempotencyKey: key })).toBe(true);

      expect(await expiredFrom()).toEqual([[own.id, -60]]);
      await identities();
    },
  );

  it('goes by the periods when the two rows’ clocks disagree', async () => {
    // Two instances, the second a few seconds behind the first: the next
    // period's grant is stamped earlier than the hold taken before it.
    const own = await period(100);
    await stamp({ id: own.id }, -9_000_000);
    const key = await hold(60);
    await stamp({ type: 'hold' }, 0);
    const next = await period(50);
    await stamp({ id: next.id }, -3_000_000);

    expect(await credits.releaseHold({ userId, idempotencyKey: key })).toBe(true);

    // By time it was `next`: the newest grant "before" the hold, with room.
    expect(await expiredFrom()).toEqual([[own.id, -60]]);
    await identities();
  });

  it('tells a grant that recorded no period by time, as it did', async () => {
    const strip = (id: string) => prisma.$executeRaw`
      UPDATE billing.credit_usages SET metadata = metadata - 'grantedInPeriod' WHERE id = ${id}::uuid`;
    const own = await period(100);
    await strip(own.id);
    await stamp({ id: own.id }, -5_000_000);
    const key = await hold(60);
    await stamp({ type: 'hold' }, 0);
    const next = await period(50);
    await strip(next.id);
    await stamp({ id: next.id }, 5_000_000);

    expect(await credits.releaseHold({ userId, idempotencyKey: key })).toBe(true);

    expect(await expiredFrom()).toEqual([[own.id, -60]]);
    await identities();
  });
});
