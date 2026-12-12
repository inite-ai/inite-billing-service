import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { CreditsService } from '../src/credits/credits.service';
import { OutboxService } from '../src/outbox/outbox.service';
import { PreparedCharges } from '../src/mcp/prepared-charges';

/**
 * Prepared charges against the real database: that a trial run leaves no
 * trace, that a commit is one transaction, and that lists racing over the same
 * customers neither deadlock nor charge twice.
 */
const URL =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@localhost:5433/inite_billing_test?schema=billing';

describe('prepared charges (integration)', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: URL } } });
  const credits = new CreditsService(prisma as any, undefined, new OutboxService(prisma as any));
  const prepared = new PreparedCharges(credits, { get: () => 'true' } as any);

  let serviceId: string;
  let alice: string;
  let bob: string;

  beforeAll(async () => {
    const service = await prisma.service.create({
      data: {
        code: `pc-${randomUUID().slice(0, 8)}`,
        name: 'Prepared charges',
        apiKey: `test-${randomUUID()}`,
      },
    });
    serviceId = service.id;
  });
  beforeEach(async () => {
    alice = `u-${randomUUID()}`;
    bob = `u-${randomUUID()}`;
    await prisma.creditBalance.createMany({
      data: [
        { userId: alice, serviceId, balance: 100, totalGranted: 100 },
        { userId: bob, serviceId, balance: 30, totalGranted: 30 },
      ],
    });
  });
  afterAll(async () => {
    await prisma.creditBalance.deleteMany({ where: { serviceId } });
    await prisma.service.delete({ where: { id: serviceId } });
    await prisma.$disconnect();
  });

  const balances = async () => {
    const rows = await prisma.creditBalance.findMany({
      where: { serviceId, userId: { in: [alice, bob] } },
    });
    const of = (u: string) => rows.find((r) => r.userId === u)!.balance;
    return [of(alice), of(bob)];
  };
  const usages = () => prisma.creditUsage.count({ where: { userId: { in: [alice, bob] } } });
  const list = () => [
    { user_id: alice, amount: 60 },
    { user_id: bob, amount: 20 },
    { user_id: alice, amount: 30 },
  ];

  it('a trial run moves nothing and writes nothing', async () => {
    const tried: any = await prepared.prepare(list(), serviceId);

    expect(tried.committable).toBe(true);
    expect(tried.charges.map((c: any) => c.simulated.remaining_balance)).toEqual([40, 10, 10]);
    expect(await balances()).toEqual([100, 30]);
    expect(await usages()).toBe(0);
  });

  it('a commit makes every charge, and a repeat makes none', async () => {
    const { hash }: any = await prepared.prepare(list(), serviceId);

    const done: any = await prepared.commit(list(), hash, serviceId);
    const again: any = await prepared.commit(list(), hash, serviceId);

    expect(done).toMatchObject({ committed: true, replayed: false });
    expect(again).toMatchObject({ committed: true, replayed: true });
    expect(await balances()).toEqual([10, 10]);
    expect(await usages()).toBe(3);
  });

  it('a list is stale once a balance it was tried on has moved', async () => {
    const { hash }: any = await prepared.prepare(list(), serviceId);
    await credits.consume({ userId: bob, serviceId, amount: 1 });

    const done: any = await prepared.commit(list(), hash, serviceId);

    expect(done).toMatchObject({ committed: false, reason: 'stale' });
    expect(await balances()).toEqual([100, 29]);
    expect(await usages()).toBe(1);
  });

  it('the same list committed many times at once is charged once', async () => {
    const { hash }: any = await prepared.prepare(list(), serviceId);

    const results: any[] = await Promise.all(
      Array.from({ length: 8 }, () => prepared.commit(list(), hash, serviceId)),
    );

    expect(results.every((r) => r.committed)).toBe(true);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await balances()).toEqual([10, 10]);
    expect(await usages()).toBe(3);
  });

  it('lists over the same customers in opposite orders do not deadlock, and never overdraw', async () => {
    const forward = [
      { user_id: alice, amount: 10 },
      { user_id: bob, amount: 10 },
    ];
    const backward = [...forward].reverse();

    // Each round: both lists are tried on the same balances, then committed together. One wins, the other is stale.
    for (let round = 0; round < 3; round++) {
      const [a, b]: any[] = await Promise.all([
        prepared.prepare(forward, serviceId),
        prepared.prepare(backward, serviceId),
      ]);
      const done: any[] = await Promise.all([
        prepared.commit(forward, a.hash, serviceId),
        prepared.commit(backward, b.hash, serviceId),
      ]);
      expect(done.filter((d) => d.committed)).toHaveLength(1);
      expect(done.find((d) => !d.committed).reason).toBe('stale');
    }
    expect(await balances()).toEqual([70, 0]);
    expect(await usages()).toBe(6);
  });

  it('a list that would overdraw gets no hash', async () => {
    const tried: any = await prepared.prepare([...list(), { user_id: bob, amount: 11 }], serviceId);

    expect(tried.committable).toBe(false);
    expect(tried.hash).toBeUndefined();
    expect(tried.would_fail).toEqual([3]);
    expect(await balances()).toEqual([100, 30]);
  });
});
