import { CreditsService } from '../src/credits/credits.service';

/**
 * A hold takes credits before the work they pay for is done.
 *
 * The properties that keep it from being a way to mint or lose credits: a
 * hold is given back at most once and for exactly what it took; a hold that
 * became a charge cannot be given back; an open hold is not a charge a retry
 * can ride on; and credits of a period that ended are not handed out again.
 */
describe('credit holds', () => {
  /** A ledger small enough to read: one balance, its usage rows. */
  const ledger = (start = { balance: 10, periodBalance: 4, totalUsed: 0, totalGranted: 10 }) => {
    const balance: any = { id: 'bal-1', userId: 'user-1', serviceId: null, ...start };
    let rows: any[] = [];
    let n = 0;
    const matches = (row: any, where: any) =>
      Object.entries(where).every(([k, v]: [string, any]) => {
        if (k === 'metadata') return (row.metadata ?? {})[v.path[0]] === v.equals;
        if (v && typeof v === 'object' && 'gt' in v) return row[k] > v.gt;
        if (v && typeof v === 'object' && 'lt' in v) return row[k] < v.lt;
        if (v && typeof v === 'object' && 'not' in v) return row[k] !== v.not;
        if (v && typeof v === 'object' && 'in' in v) return v.in.includes(row[k]);
        return row[k] === v;
      });
    const apply = (data: any) => {
      for (const [k, v] of Object.entries<any>(data)) {
        if (v && typeof v === 'object' && 'increment' in v) balance[k] += v.increment;
        else if (v && typeof v === 'object' && 'decrement' in v) balance[k] -= v.decrement;
        else balance[k] = v;
      }
      return { ...balance };
    };
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      creditBalance: {
        findFirst: jest.fn(async () => ({ ...balance })),
        findUnique: jest.fn(async () => ({ ...balance })),
        update: jest.fn(async ({ data }: any) => apply(data)),
      },
      creditUsage: {
        findFirst: jest.fn(async ({ where }: any) => rows.find((r) => matches(r, where)) ?? null),
        findMany: jest.fn(async ({ where }: any) => rows.filter((r) => matches(r, where))),
        create: jest.fn(async ({ data }: any) => {
          const row = { id: `u-${++n}`, createdAt: new Date(Date.now() + n), ...data };
          rows.push(row);
          return row;
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const hit = rows.filter((r) => matches(r, where));
          hit.forEach((r) => Object.assign(r, data));
          return { count: hit.length };
        }),
        deleteMany: jest.fn(async ({ where }: any) => {
          const before = rows.length;
          rows = rows.filter((r) => !matches(r, where));
          return { count: before - rows.length };
        }),
      },
    };
    const prisma: any = { ...tx, $transaction: jest.fn((fn: any) => fn(tx)) };
    const service = new CreditsService(prisma, undefined, { emit: jest.fn() } as any);
    return { service, balance, rows: () => rows, add: (row: any) => rows.push(row) };
  };
  const who = { userId: 'user-1', idempotencyKey: 'call-1' };

  it('takes the credits at once, as a hold and not yet a charge', async () => {
    const { service, balance, rows } = ledger();

    const held = await service.consume({ ...who, amount: 6, hold: true });

    expect(held).toMatchObject({ success: true, remainingBalance: 4, creditsCharged: 6 });
    expect(balance).toMatchObject({ balance: 4, periodBalance: 0, totalUsed: 6 });
    expect(rows()[0]).toMatchObject({ type: 'hold', amount: -6 });
  });

  it('refuses a hold the balance cannot cover, and one without a key', async () => {
    const { service, balance, rows } = ledger();

    expect(await service.consume({ ...who, amount: 11, hold: true })).toMatchObject({
      success: false,
    });
    await expect(service.consume({ userId: 'user-1', amount: 1, hold: true })).rejects.toThrow();
    expect(balance.balance).toBe(10);
    expect(rows()).toHaveLength(0);
  });

  it('gives a released hold back exactly, into the buckets it came from', async () => {
    const { service, balance, rows } = ledger();
    await service.consume({ ...who, amount: 6, hold: true });

    expect(await service.releaseHold(who)).toBe(true);

    expect(balance).toMatchObject({ balance: 10, periodBalance: 4, totalUsed: 0 });
    expect(rows()).toHaveLength(0);
  });

  it('gives a hold back once: a second release finds nothing', async () => {
    const { service, balance } = ledger();
    await service.consume({ ...who, amount: 6, hold: true });
    await service.releaseHold(who);

    expect(await service.releaseHold(who)).toBe(false);

    expect(balance.balance).toBe(10);
  });

  it('cannot give back a hold that became a charge', async () => {
    const { service, balance, rows } = ledger();
    await service.consume({ ...who, amount: 6, hold: true });

    expect(await service.settleHold(who)).toBe(true);
    expect(await service.releaseHold(who)).toBe(false);

    expect(balance).toMatchObject({ balance: 4, totalUsed: 6 });
    expect(rows()[0].type).toBe('consume');
  });

  it('cannot give back an ordinary charge, whatever key it carries', async () => {
    const { service, balance } = ledger();
    await service.consume({ ...who, amount: 6 });

    expect(await service.releaseHold(who)).toBe(false);

    expect(balance.balance).toBe(4);
  });

  it('does not let a retry ride on a hold that is still open', async () => {
    const { service, balance } = ledger();
    await service.consume({ ...who, amount: 6, hold: true });

    const retry = await service.consume({ ...who, amount: 6, hold: true });

    expect(retry).toMatchObject({ success: false, pending: true });
    expect(balance.balance).toBe(4);
  });

  it('answers a retry of a settled hold as the charge it was', async () => {
    const { service, balance } = ledger();
    await service.consume({ ...who, amount: 6, hold: true });
    await service.settleHold(who);

    const retry = await service.consume({ ...who, amount: 6, hold: true });

    expect(retry).toMatchObject({ success: true, replayed: true });
    expect(balance.balance).toBe(4);
  });

  it('does not hand back credits of a period that ended while the hold was open', async () => {
    const { service, balance, add, rows } = ledger();
    await service.consume({ ...who, amount: 6, hold: true }); // 4 from the period, 2 purchased
    // The period turns over: the expiring bucket is replaced.
    balance.balance = 7;
    balance.periodBalance = 5;
    balance.totalGranted += 7 - 4;
    // Counted, as `resetForPeriod` does: the hold tells by the count.
    balance.periodSeq = (balance.periodSeq ?? 0) + 1;
    add({
      id: 'reset',
      type: 'reset',
      creditBalanceId: 'bal-1',
      createdAt: new Date(Date.now() + 60_000),
    });

    expect(await service.releaseHold(who)).toBe(true);

    // Only the 2 purchased credits come back. The 4 that expired leave what
    // was granted and are written down: 9 = 9 granted - 0 used.
    expect(balance).toMatchObject({
      balance: 9,
      periodBalance: 5,
      totalUsed: 0,
      totalGranted: 10 + (7 - 4) - 4,
    });
    expect(rows().filter((r: any) => r.type === 'expired')).toEqual([
      expect.objectContaining({
        amount: -4,
        metadata: expect.objectContaining({ expiredGrantId: null }),
      }),
    ]);
  });

  it("settles a hold for less and gives the rest back, the period's credits charged first", async () => {
    const { service, balance, rows } = ledger();
    await service.consume({ ...who, amount: 6, hold: true }); // 4 from the period, 2 purchased

    expect(await service.settleHold({ ...who, amount: 1 })).toBe(true);

    // 1 charged, from the period: 3 go back to the period, 2 to purchased.
    expect(balance).toMatchObject({ balance: 9, periodBalance: 3, totalUsed: 1 });
    expect(rows()[0]).toMatchObject({ type: 'consume', amount: -1 });
    // Once: the hold is a charge now, there is nothing left to settle or release.
    expect(await service.settleHold({ ...who, amount: 0 })).toBe(false);
    expect(await service.releaseHold(who)).toBe(false);
    expect(balance.balance).toBe(9);
  });

  it('never settles a hold for more than it took, or for a fraction', async () => {
    for (const amount of [7, 1e9, -3, 2.5]) {
      const { service, balance, rows } = ledger();
      await service.consume({ ...who, amount: 6, hold: true });

      expect(await service.settleHold({ ...who, amount })).toBe(true);

      const charged = Math.abs(rows()[0].amount);
      expect(charged).toBeLessThanOrEqual(6);
      expect(Number.isInteger(charged)).toBe(true);
      expect(balance.balance).toBe(10 - charged);
      expect(balance.totalUsed).toBe(charged);
    }
  });

  it('settles a hold for nothing as a charge of zero, all of it back', async () => {
    const { service, balance, rows } = ledger();
    await service.consume({ ...who, amount: 6, hold: true });

    expect(await service.settleHold({ ...who, amount: 0 })).toBe(true);

    expect(balance).toMatchObject({ balance: 10, periodBalance: 4, totalUsed: 0 });
    expect(rows()[0]).toMatchObject({ type: 'consume' });
    expect(Math.abs(rows()[0].amount)).toBe(0);
  });

  it("does not hand back the ended period's credits when settling for less", async () => {
    const { service, balance, add, rows } = ledger();
    await service.consume({ ...who, amount: 6, hold: true }); // 4 from the period, 2 purchased
    balance.balance = 7;
    balance.periodBalance = 5;
    balance.totalGranted += 7 - 4;
    // Counted, as `resetForPeriod` does: the hold tells by the count.
    balance.periodSeq = (balance.periodSeq ?? 0) + 1;
    add({
      id: 'reset',
      type: 'reset',
      creditBalanceId: 'bal-1',
      createdAt: new Date(Date.now() + 60_000),
    });

    expect(await service.settleHold({ ...who, amount: 1 })).toBe(true);

    // 5 would go back; the 3 that were the old period's do not, and leave
    // what was granted: 9 = 10 granted - 1 used.
    expect(balance).toMatchObject({
      balance: 9,
      periodBalance: 5,
      totalUsed: 1,
      totalGranted: 10 + (7 - 4) - 3,
    });
    expect(rows().filter((r: any) => r.type === 'expired')).toEqual([
      expect.objectContaining({ amount: -3 }),
    ]);
  });

  it('sweeps only holds older than the age given', async () => {
    const { service, balance, rows } = ledger();
    await service.consume({ ...who, amount: 3, hold: true });
    await service.consume({ userId: 'user-1', idempotencyKey: 'call-2', amount: 2, hold: true });
    rows()[0].createdAt = new Date(Date.now() - 10 * 60_000);

    expect(await service.releaseStaleHolds(2 * 60_000)).toBe(1);

    expect(balance.balance).toBe(8);
    expect(rows().map((r) => r.idempotencyKey)).toEqual(['call-2']);
  });
});
