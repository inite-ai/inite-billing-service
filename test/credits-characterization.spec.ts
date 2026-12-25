import { BadRequestException, Logger } from '@nestjs/common';
import { CreditsService, HOLD_KEY_PREFIX } from '../src/credits/credits.service';
import { CREDITS_GRANTED, CREDITS_REVOKED } from '../src/credits/credit-events';

/**
 * What the credit ledger does today, written down before its service is split
 * into parts: the paths the other suites leave unpinned. Refusals and their
 * wording, what a refused or lost race writes (nothing), the rows and events
 * of grants and revocations, the queries of the admin reads, and the log
 * lines. Nothing here says the behaviour is right, only that it is the
 * behaviour, so a move of code that changes it fails.
 */
describe('credits ledger, as it behaves', () => {
  /** One balance and its usage rows, in memory. */
  const ledger = (start: Record<string, any> = {}) => {
    const balance: any = {
      id: 'bal-1',
      userId: 'user-1',
      serviceId: null,
      balance: 10,
      periodBalance: 4,
      totalGranted: 10,
      totalUsed: 0,
      resetsAt: null,
      ...start,
    };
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
        update: jest.fn(async ({ where, data }: any) => {
          const row = rows.find((r) => r.id === where.id);
          Object.assign(row, data);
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
    const outbox = { emit: jest.fn() };
    const metering: any = {
      resolveFeature: jest.fn(async (code: string) => ({ id: 'f-1', code, name: 'Chat' })),
      computeCredits: jest.fn(() => 3),
      evaluateQuotas: jest.fn(async () => ({ softCapCrossed: [] })),
      emitSoftCapWarnings: jest.fn(),
    };
    const build = (withMetering = false) =>
      new CreditsService(prisma, withMetering ? metering : undefined, outbox as any);
    return {
      service: build(),
      metered: () => build(true),
      balance,
      tx,
      prisma,
      outbox,
      metering,
      rows: () => rows,
      add: (row: any) => {
        const full = {
          id: `u-${++n}`,
          creditBalanceId: 'bal-1',
          createdAt: new Date(Date.now() + n),
          ...row,
        };
        rows.push(full);
        return full;
      },
    };
  };

  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('consume', () => {
    it('refuses, before any transaction, a request it cannot price', async () => {
      const { service, metered, prisma } = ledger();
      const refused = async (call: Promise<unknown>, message: string) => {
        await expect(call).rejects.toThrow(BadRequestException);
        await expect(call).rejects.toThrow(message);
      };
      await refused(
        service.consume({ userId: 'user-1', amount: 1, hold: true }),
        'A hold needs an idempotencyKey',
      );
      await refused(
        service.consume({ userId: 'user-1', featureCode: 'chat', units: 1 }),
        'Metered consumption is not available',
      );
      await refused(
        metered().consume({ userId: 'user-1', featureCode: 'chat', units: 0 }),
        'units (positive integer) is required with featureCode',
      );
      await refused(
        service.consume({ userId: 'user-1', amount: -1 }),
        'Either amount (>= 0) or featureCode+units is required',
      );
      await refused(
        service.consume({ userId: 'user-1' }),
        'Either amount (>= 0) or featureCode+units is required',
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('writes nothing when the balance cannot cover the charge', async () => {
      const { service, tx, balance } = ledger();
      expect(await service.consume({ userId: 'user-1', amount: 11 })).toEqual({
        success: false,
        remainingBalance: 10,
        error: 'Insufficient credits',
      });
      expect(tx.creditBalance.update).not.toHaveBeenCalled();
      expect(tx.creditUsage.create).not.toHaveBeenCalled();
      expect(balance.balance).toBe(10);
    });

    it('locks the balance before it reads anything', async () => {
      const { service, tx } = ledger();
      await service.consume({ userId: 'user-1', amount: 1, idempotencyKey: 'k' });
      const lock = tx.$queryRaw.mock.invocationCallOrder[0];
      expect(lock).toBeLessThan(tx.creditUsage.findFirst.mock.invocationCallOrder[0]);
      expect(lock).toBeLessThan(tx.creditBalance.findFirst.mock.invocationCallOrder[0]);
      expect(tx.$queryRaw.mock.calls[0][0].strings.join('?')).toContain('FOR UPDATE');
    });

    it('takes a flat charge from the period first and writes a plain consume row', async () => {
      const { service, balance, rows } = ledger();
      expect(await service.consume({ userId: 'user-1', amount: 6 })).toEqual({
        success: true,
        remainingBalance: 4,
      });
      expect(balance).toMatchObject({ balance: 4, periodBalance: 0, totalUsed: 6 });
      expect(rows()[0]).toMatchObject({
        creditBalanceId: 'bal-1',
        userId: 'user-1',
        amount: -6,
        type: 'consume',
        description: 'Credits consumed',
        idempotencyKey: null,
        metadata: {},
      });
      expect(rows()[0]).not.toHaveProperty('featureCode');
      expect(log).toHaveBeenCalledWith('Consumed 6 credits from user user-1 (service: global)');
    });

    it('does not touch a period bucket that is in debt', async () => {
      const { service, tx } = ledger({ periodBalance: -2 });
      await service.consume({ userId: 'user-1', amount: 3 });
      expect(tx.creditBalance.update.mock.calls[0][0].data).toEqual({
        balance: { decrement: 3 },
        totalUsed: { increment: 3 },
      });
    });

    it('records on a hold what it took from the period, and says what it held', async () => {
      const { service, rows } = ledger();
      const held = await service.consume({
        userId: 'user-1',
        serviceId: 'svc-1',
        amount: 6,
        hold: true,
        idempotencyKey: 'k',
        metadata: { call: 'c-1' },
      });
      expect(held).toEqual({ success: true, remainingBalance: 4, creditsCharged: 6 });
      expect(rows()[0]).toMatchObject({
        type: 'hold',
        amount: -6,
        idempotencyKey: 'k',
        metadata: { call: 'c-1', heldFromPeriod: 4 },
      });
      expect(log).toHaveBeenCalledWith('Held 6 credits from user user-1 (service: svc-1)');
    });

    it('answers a repeated key with the charge it matched, and an open hold as pending', async () => {
      const { service, add, tx } = ledger();
      const charged = add({
        userId: 'user-1',
        idempotencyKey: 'done',
        type: 'consume',
        amount: -2,
        metadata: null,
      });
      add({ userId: 'user-1', idempotencyKey: 'open', type: 'hold', amount: -3 });

      expect(
        await service.consume({ userId: 'user-1', amount: 2, idempotencyKey: 'done' }),
      ).toEqual({
        success: true,
        remainingBalance: 10,
        replayed: true,
        earlier: { metadata: {}, createdAt: charged.createdAt, amount: 2 },
      });
      // The key again for another amount is not that charge.
      expect(
        await service.consume({ userId: 'user-1', amount: 9, idempotencyKey: 'done' }),
      ).toEqual({
        success: false,
        remainingBalance: 10,
        error: 'This idempotency key was already used for a different charge',
        conflict: true,
        earlier: { metadata: {}, createdAt: charged.createdAt, amount: 2 },
      });
      expect(
        await service.consume({ userId: 'user-1', amount: 9, idempotencyKey: 'open' }),
      ).toEqual({
        success: false,
        remainingBalance: 10,
        error: 'A call with this key is in progress',
        pending: true,
      });
      expect(tx.creditBalance.update).not.toHaveBeenCalled();
    });

    it('prices a metered charge by the registry and records what was metered', async () => {
      const { metered, metering, rows } = ledger();
      const out = await metered().consume({
        userId: 'user-1',
        featureCode: 'chat',
        units: 7,
        modelTier: 'large',
      });
      expect(out).toEqual({ success: true, remainingBalance: 7, creditsCharged: 3 });
      expect(metering.computeCredits).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'chat' }),
        7,
        'large',
      );
      expect(metering.evaluateQuotas.mock.calls[0][1]).toEqual({
        userId: 'user-1',
        serviceId: undefined,
        balanceId: 'bal-1',
        featureCode: 'chat',
        featureId: 'f-1',
        unitsToAdd: 7,
        creditsToAdd: 3,
      });
      expect(rows()[0]).toMatchObject({
        amount: -3,
        description: 'Chat usage',
        featureCode: 'chat',
        units: 7,
        modelTier: 'large',
      });
      expect(log).toHaveBeenCalledWith(
        'Consumed 3 credits from user user-1 (service: global, feature: chat, units: 7)',
      );
      expect(metering.emitSoftCapWarnings).not.toHaveBeenCalled();
    });

    it('stops at a hard cap with the quota and no writes', async () => {
      const { metered, metering, tx } = ledger();
      const hit = {
        window: 'day',
        limitUnits: 5,
        limitCredits: null,
        usedUnits: 5,
        usedCredits: 2,
      };
      metering.evaluateQuotas.mockResolvedValue({ hardCapHit: { ...hit, extra: 1 } });
      expect(await metered().consume({ userId: 'user-1', featureCode: 'chat', units: 1 })).toEqual({
        success: false,
        remainingBalance: 10,
        error: 'Quota exceeded',
        quota: hit,
      });
      expect(tx.creditBalance.update).not.toHaveBeenCalled();
      expect(tx.creditUsage.create).not.toHaveBeenCalled();
    });
  });

  describe('creditsFor', () => {
    it('is the amount itself for a flat charge of whole credits, zero included', async () => {
      const { service } = ledger();
      expect(await service.creditsFor({ amount: 5 })).toBe(5);
      expect(await service.creditsFor({ amount: 0 })).toBe(0);
    });

    it('refuses a fraction, a negative, and nothing at all', async () => {
      const { service } = ledger();
      for (const amount of [1.5, -1, undefined, '3' as any, NaN]) {
        await expect(service.creditsFor({ amount })).rejects.toThrow(
          'Either amount (>= 0) or featureCode+units is required',
        );
      }
    });

    it('prices a feature by the registry, and refuses one without units or without a registry', async () => {
      const { service, metered, metering } = ledger();
      expect(await metered().creditsFor({ featureCode: 'chat', units: 2, modelTier: 't' })).toBe(3);
      expect(metering.resolveFeature).toHaveBeenCalledWith('chat');
      expect(metering.computeCredits).toHaveBeenCalledWith(expect.anything(), 2, 't');
      await expect(metered().creditsFor({ featureCode: 'chat' })).rejects.toThrow(
        'units (positive integer) is required with featureCode',
      );
      await expect(service.creditsFor({ featureCode: 'chat', units: 2 })).rejects.toThrow(
        'Metered consumption is not available',
      );
    });
  });

  describe('chargeByKey', () => {
    it('returns a charge and never an open hold', async () => {
      const { service, add } = ledger();
      const charge = add({
        userId: 'user-1',
        idempotencyKey: 'k1',
        type: 'consume',
        amount: -4,
        metadata: null,
      });
      add({ userId: 'user-1', idempotencyKey: 'k2', type: 'hold', amount: -1 });
      expect(await service.chargeByKey('user-1', 'k1')).toEqual({
        metadata: {},
        createdAt: charge.createdAt,
        amount: 4,
      });
      expect(await service.chargeByKey('user-1', 'k2')).toBeNull();
      expect(await service.chargeByKey('user-2', 'k1')).toBeNull();
    });
  });

  describe('together', () => {
    it('shows each balance as it stands under the lock, and none where there is none', async () => {
      const { service, tx } = ledger();
      // Locked in the order of their keys, not the order given: `ghost` first.
      tx.$queryRaw
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          { id: 'bal-1', balance: 10, period_balance: 4, total_used: 0, total_granted: 10 },
        ]);
      const seen = await service.together(
        [{ userId: 'user-1' }, { userId: 'user-1' }, { userId: 'ghost', serviceId: 's' }],
        async ({ basis }) => [basis('user-1'), basis('ghost', 's'), basis('never-locked')],
      );
      expect(seen).toEqual(['bal-1:10:4:0:10', 'none', 'none']);
      expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
    });

    it('finds an earlier charge under a key, not an open hold', async () => {
      const { service, add } = ledger();
      const charge = add({ userId: 'user-1', idempotencyKey: 'k1', type: 'consume', amount: -4 });
      add({ userId: 'user-1', idempotencyKey: 'k2', type: 'hold', amount: -1 });
      const found = await service.together([], async ({ chargedUnder }) => [
        await chargedUnder('user-1', 'k1'),
        await chargedUnder('user-1', 'k2'),
      ]);
      expect(found).toEqual([{ amount: 4, createdAt: charge.createdAt }, null]);
    });

    it('charges without a log line, and passes on what the work throws', async () => {
      const { service, balance } = ledger();
      const out = await service.together([{ userId: 'user-1' }], ({ charge }) =>
        charge({ userId: 'user-1', amount: 2 }),
      );
      expect(out).toEqual({ success: true, remainingBalance: 8 });
      expect(balance.balance).toBe(8);
      expect(log).not.toHaveBeenCalled();
      await expect(
        service.together([{ userId: 'user-1' }], async () => {
          throw new Error('work failed');
        }),
      ).rejects.toThrow('work failed');
    });

    it('refuses inside the transaction a charge it cannot price', async () => {
      const { service, tx } = ledger();
      await expect(
        service.together([{ userId: 'user-1' }], ({ charge }) =>
          charge({ userId: 'user-1', amount: 1.5 }),
        ),
      ).rejects.toThrow('Either amount (>= 0) or featureCode+units is required');
      expect(tx.creditUsage.create).not.toHaveBeenCalled();
    });
  });

  describe('grant', () => {
    const source = {
      source: 'subscription',
      companyId: 'co-1',
      periodStart: new Date('2026-01-01T00:00:00.000Z'),
      periodEnd: new Date('2026-02-01T00:00:00.000Z'),
    } as any;

    it('grants once per order: the second finds the row and moves nothing', async () => {
      const { service, add, tx, outbox } = ledger();
      add({ creditBalanceId: 'bal-1', orderId: 'o-1', type: 'grant', amount: 5 });
      const out = await service.grant({ userId: 'user-1', amount: 5, orderId: 'o-1' });
      expect(out.balance).toBe(10);
      expect(tx.creditBalance.update).not.toHaveBeenCalled();
      expect(tx.creditUsage.create).not.toHaveBeenCalled();
      expect(outbox.emit).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith('Credits for order o-1 were already granted — skipping');
    });

    it('puts period credits in the period bucket, and announces a grant that names its source', async () => {
      const { service, balance, rows, outbox, tx } = ledger();
      const resetsAt = new Date('2026-02-01T00:00:00.000Z');
      await service.grant({
        userId: 'user-1',
        amount: 5,
        bucket: 'period',
        orderId: 'o-2',
        resetsAt,
        source,
      });
      expect(balance).toMatchObject({
        balance: 15,
        periodBalance: 9,
        totalGranted: 15,
        resetsAt,
      });
      expect(rows()[0]).toMatchObject({
        type: 'grant',
        amount: 5,
        description: 'Credits granted',
        orderId: 'o-2',
        metadata: {
          bucket: 'period',
          source: 'subscription',
          periodStart: '2026-01-01T00:00:00.000Z',
          periodEnd: '2026-02-01T00:00:00.000Z',
          companyId: 'co-1',
        },
      });
      expect(outbox.emit).toHaveBeenCalledTimes(1);
      const [event, payload, options] = outbox.emit.mock.calls[0];
      expect(event).toBe(CREDITS_GRANTED);
      expect(payload).toEqual({
        grant_id: rows()[0].id,
        order_id: 'o-2',
        user_id: 'user-1',
        company_id: 'co-1',
        source: 'subscription',
        bucket: 'period',
        amount: 5,
        period_start: '2026-01-01T00:00:00.000Z',
        period_end: '2026-02-01T00:00:00.000Z',
      });
      expect(options).toEqual({ serviceId: null, tx });
      expect(log).toHaveBeenCalledWith('Granted 5 credits to user user-1 (service: global)');
    });

    it('keeps purchased credits out of the period, the reset date as it was, and stays silent without a source', async () => {
      const resetsAt = new Date('2026-03-01T00:00:00.000Z');
      const { service, tx, rows, outbox } = ledger({ resetsAt });
      await service.grant({ reference: 't:1', userId: 'user-1', amount: 5 });
      expect(tx.creditBalance.update.mock.calls[0][0].data).toEqual({
        balance: { increment: 5 },
        totalGranted: { increment: 5 },
        resetsAt,
      });
      expect(rows()[0]).toMatchObject({ orderId: null, metadata: { bucket: 'purchased' } });
      expect(outbox.emit).not.toHaveBeenCalled();
    });
  });

  describe('resetForPeriod', () => {
    const resetsAt = new Date('2026-02-01T00:00:00.000Z');

    it('expires what is left of the period, naming the grant it came from', async () => {
      const { service, balance, rows, add } = ledger();
      const last = add({
        creditBalanceId: 'bal-1',
        type: 'grant',
        amount: 4,
        metadata: { bucket: 'period' },
      });
      await service.resetForPeriod({ userId: 'user-1', newBalance: 7, resetsAt, orderId: 'o-3' });
      expect(balance).toMatchObject({ balance: 13, periodBalance: 7, totalGranted: 13, resetsAt });
      expect(rows()[1]).toMatchObject({
        type: 'reset',
        amount: -4,
        description: 'Period reset: 4 credits expired',
        orderId: 'o-3',
        metadata: { expiredGrantId: last.id },
      });
      expect(rows()[2]).toMatchObject({
        type: 'grant',
        amount: 7,
        description: 'Period reset: 7 credits granted',
        orderId: 'o-3',
        metadata: { bucket: 'period' },
      });
      expect(log).toHaveBeenCalledWith(
        'Reset credits for user user-1 (service: global): period balance 7',
      );
    });

    it('writes no reset row over a period in debt: the new grant settles it', async () => {
      const { service, balance, rows } = ledger({ balance: 3, periodBalance: -2 });
      await service.resetForPeriod({ reference: 't:1', userId: 'user-1', newBalance: 7, resetsAt });
      expect(balance).toMatchObject({ balance: 10, periodBalance: 5, totalGranted: 17 });
      expect(rows().map((r) => r.type)).toEqual(['grant']);
    });

    it('does nothing for an order that has granted already', async () => {
      const { service, add, tx } = ledger();
      add({ creditBalanceId: 'bal-1', orderId: 'o-3', type: 'grant', amount: 7 });
      await service.resetForPeriod({ userId: 'user-1', newBalance: 7, resetsAt, orderId: 'o-3' });
      expect(tx.creditBalance.update).not.toHaveBeenCalled();
      expect(tx.creditUsage.create).not.toHaveBeenCalled();
    });
  });

  describe('revokeGrant', () => {
    const grant = { id: 'g-1', metadata: { bucket: 'period', companyId: 'co-1' } };

    it('revokes a grant once: the second call finds the reversal and moves nothing', async () => {
      const { service, add, tx, outbox } = ledger();
      add({ creditBalanceId: 'bal-1', type: 'purchase_reversal', metadata: { grantId: 'g-1' } });
      await service.revokeGrant({ userId: 'user-1', amount: 5, orderId: 'o-1', grant });
      expect(tx.creditBalance.update).not.toHaveBeenCalled();
      expect(tx.creditUsage.create).not.toHaveBeenCalled();
      expect(outbox.emit).not.toHaveBeenCalled();
    });

    it('takes only what has not expired, and announces the whole grant', async () => {
      const { service, add, balance, rows, outbox, tx } = ledger();
      add({
        creditBalanceId: 'bal-1',
        type: 'reset',
        amount: -2,
        metadata: { expiredGrantId: 'g-1' },
      });
      await service.revokeGrant({ userId: 'user-1', amount: 5, orderId: 'o-1', grant });
      expect(balance).toMatchObject({ balance: 7, periodBalance: 1, totalGranted: 7 });
      expect(rows()[1]).toMatchObject({
        type: 'purchase_reversal',
        amount: -3,
        description: 'Revoked: order o-1 refunded',
        orderId: 'o-1',
        metadata: { grantId: 'g-1' },
      });
      expect(outbox.emit).toHaveBeenCalledWith(
        CREDITS_REVOKED,
        {
          grant_id: 'g-1',
          order_id: 'o-1',
          user_id: 'user-1',
          company_id: 'co-1',
          bucket: 'period',
          amount: 5,
        },
        { serviceId: null, tx },
      );
      expect(log).toHaveBeenCalledWith('Revoked 3 credits from user user-1 for refunded order o-1');
    });

    it('writes a reversal of zero when the whole grant had expired', async () => {
      const { service, add, balance, rows } = ledger();
      add({
        creditBalanceId: 'bal-1',
        type: 'reset',
        amount: -9,
        metadata: { expiredGrantId: 'g-1' },
      });
      await service.revokeGrant({ userId: 'user-1', amount: 5, orderId: 'o-1', grant });
      expect(balance.balance).toBe(10);
      expect(Object.is(rows()[1].amount, 0)).toBe(true);
    });

    it('takes a grant that names no row from the purchased credits, without an event, and warns of a debt', async () => {
      const { service, balance, rows, outbox } = ledger({ balance: 2, periodBalance: 0 });
      await service.revokeGrant({ userId: 'user-1', amount: 5, orderId: 'o-1', reason: 'why' });
      expect(balance).toMatchObject({ balance: -3, periodBalance: 0, totalGranted: 5 });
      expect(rows()[0]).toMatchObject({ amount: -5, description: 'why', metadata: {} });
      expect(outbox.emit).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        'Revoked 5 credits from user user-1 for refunded order o-1: balance is now -3 (they had already been spent)',
      );
    });
  });

  describe('holds', () => {
    const who = { userId: 'user-1', idempotencyKey: 'k' };
    const hold = (l: ReturnType<typeof ledger>, extra: Record<string, any> = {}) => {
      l.balance.balance -= 6;
      l.balance.periodBalance -= 4;
      l.balance.totalUsed += 6;
      return l.add({
        creditBalanceId: 'bal-1',
        userId: 'user-1',
        idempotencyKey: 'k',
        type: 'hold',
        amount: -6,
        metadata: { heldFromPeriod: 4, call: 'c-1' },
        ...extra,
      });
    };

    it('settles for what was held without a transaction, recording the usage reported', async () => {
      const l = ledger();
      hold(l);
      expect(await l.service.settleHold({ ...who, units: 3, modelTier: 'large' })).toBe(true);
      expect(l.prisma.$transaction).not.toHaveBeenCalled();
      expect(l.tx.creditUsage.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', idempotencyKey: 'k', type: 'hold' },
        data: { type: 'consume', units: 3, modelTier: 'large' },
      });
      expect(await l.service.settleHold(who)).toBe(false);
    });

    it('ignores units that are not a positive whole number', async () => {
      for (const units of [0, -1, 1.5]) {
        const l = ledger();
        hold(l);
        await l.service.settleHold({ ...who, units });
        expect(l.tx.creditUsage.updateMany.mock.calls[0][0].data).toEqual({ type: 'consume' });
      }
    });

    it('moves nothing when a settle for less loses the hold behind the lock', async () => {
      const l = ledger();
      hold(l);
      l.tx.creditUsage.updateMany.mockResolvedValueOnce({ count: 0 });
      expect(await l.service.settleHold({ ...who, amount: 2 })).toBe(false);
      expect(l.tx.creditBalance.update).not.toHaveBeenCalled();
      const lock = l.tx.$queryRaw.mock.invocationCallOrder[0];
      expect(lock).toBeLessThan(l.tx.creditUsage.updateMany.mock.invocationCallOrder[0]);
    });

    it('moves nothing when a release loses the hold behind the lock', async () => {
      const l = ledger();
      hold(l);
      l.tx.creditUsage.deleteMany.mockResolvedValueOnce({ count: 0 });
      expect(await l.service.releaseHold(who)).toBe(false);
      expect(l.tx.creditBalance.update).not.toHaveBeenCalled();
      const lock = l.tx.$queryRaw.mock.invocationCallOrder[0];
      expect(lock).toBeLessThan(l.tx.creditUsage.deleteMany.mock.invocationCallOrder[0]);
    });

    it('settles for less with one log line saying what went back', async () => {
      const l = ledger();
      hold(l);
      expect(await l.service.settleHold({ ...who, amount: 5, units: 2 })).toBe(true);
      expect(l.rows()[0]).toMatchObject({ type: 'consume', amount: -5, units: 2 });
      expect(l.balance).toMatchObject({ balance: 5, periodBalance: 0, totalUsed: 5 });
      expect(log).toHaveBeenCalledWith('Settled a hold of 6 credits for 5 for user user-1, 1 back');
    });

    it('treats a hold with no readable period share as taken from purchased credits', async () => {
      for (const heldFromPeriod of [undefined, 1.5, 'x']) {
        const l = ledger();
        hold(l, { metadata: { heldFromPeriod } });
        await l.service.releaseHold(who);
        expect(l.balance).toMatchObject({ balance: 10, periodBalance: 0, totalUsed: 0 });
      }
    });

    it('keeps a released hold as a release of zero, with what went back and why', async () => {
      const l = ledger();
      hold(l);
      expect(await l.service.releaseHold({ ...who, keep: { reason: 'expired' } })).toBe(true);
      const row = l.rows()[0];
      expect(row).toMatchObject({
        type: 'release',
        amount: 0,
        metadata: {
          heldFromPeriod: 4,
          call: 'c-1',
          held: 6,
          released: 6,
          releaseReason: 'expired',
        },
      });
      expect(typeof row.metadata.releasedAt).toBe('string');
      expect(l.balance).toMatchObject({ balance: 10, periodBalance: 4, totalUsed: 0 });
      expect(log).toHaveBeenCalledWith('Released a hold of 6 credits for user user-1');
      expect(await l.service.releaseHold({ ...who, keep: { reason: 'released' } })).toBe(false);
    });

    it('sweeps the oldest stale holds that are not addressed by id, up to a limit', async () => {
      const l = ledger();
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      l.prisma.creditUsage.findMany = jest.fn().mockResolvedValue([
        { userId: 'user-1', idempotencyKey: 'a' },
        { userId: 'user-1', idempotencyKey: 'b' },
      ]);
      // Only `a` is still an open hold: `b` was settled between the read and its turn.
      hold(l, { idempotencyKey: 'a' });
      expect(await l.service.releaseStaleHolds(60_000, 7)).toBe(1);
      expect(l.prisma.creditUsage.findMany).toHaveBeenCalledWith({
        where: {
          type: 'hold',
          createdAt: { lt: new Date(940_000) },
          idempotencyKey: { not: { startsWith: HOLD_KEY_PREFIX } },
        },
        select: { userId: true, idempotencyKey: true },
        orderBy: { createdAt: 'asc' },
        take: 7,
      });
      expect(l.rows()).toEqual([]);
      expect(l.balance).toMatchObject({ balance: 10, periodBalance: 4, totalUsed: 0 });
      expect(warn).toHaveBeenCalledWith('Released 1 stale credit hold(s)');
      now.mockRestore();
    });

    it('sweeps two hundred at a time unless told otherwise, and is quiet when nothing was stale', async () => {
      const l = ledger();
      l.prisma.creditUsage.findMany = jest.fn().mockResolvedValue([]);
      expect(await l.service.releaseStaleHolds(60_000)).toBe(0);
      expect(l.prisma.creditUsage.findMany.mock.calls[0][0].take).toBe(200);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('adminAdjust', () => {
    it('refuses to take more than the balance holds, as a conflict that names both', async () => {
      const { service, tx } = ledger();
      const call = service.adminAdjust({ userId: 'user-1', amount: -11, description: 'd' });
      await expect(call).rejects.toThrow(
        'Cannot adjust by -11: the balance is 10 and does not cover it. The adjustment would leave a negative balance.',
      );
      await expect(call).rejects.toMatchObject({
        status: 409,
        response: { statusCode: 409, code: 'adjust_exceeds_balance', balance: 10, requested: -11 },
      });
      expect(tx.creditBalance.update).not.toHaveBeenCalled();
      expect(tx.creditUsage.create).not.toHaveBeenCalled();
    });

    it('takes purchased credits first and the rest from the period', async () => {
      const { service, balance, rows } = ledger();
      await service.adminAdjust({ userId: 'user-1', amount: -8, description: 'correction' });
      expect(balance).toMatchObject({
        balance: 2,
        periodBalance: 2,
        totalUsed: 0,
        totalGranted: 2,
      });
      expect(rows()[0]).toEqual(
        expect.objectContaining({
          creditBalanceId: 'bal-1',
          userId: 'user-1',
          amount: -8,
          type: 'admin_adjust',
          description: 'correction',
        }),
      );
      expect(log).toHaveBeenCalledWith(
        'Admin adjusted -8 credits for user user-1 (service: global): "correction"',
      );
    });

    it('adds to the purchased credits, and refuses an adjustment of zero before anything is read', async () => {
      const { service, tx, outbox } = ledger();
      await service.adminAdjust({ userId: 'user-1', amount: 5, description: 'gift' });
      expect(tx.creditBalance.update.mock.calls[0][0].data).toEqual({
        balance: { increment: 5 },
        totalGranted: { increment: 5 },
      });
      await expect(
        service.adminAdjust({ userId: 'user-1', amount: 0, description: 'nothing' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(tx.creditBalance.update).toHaveBeenCalledTimes(1);
      expect(tx.creditUsage.create).toHaveBeenCalledTimes(1);
      expect(outbox.emit).not.toHaveBeenCalled();
    });
  });

  describe('reads', () => {
    const reads = () => {
      const prisma: any = {
        creditBalance: {
          findMany: jest.fn().mockResolvedValue([{ id: 'bal-1' }]),
          count: jest.fn().mockResolvedValue(41),
        },
        creditUsage: {
          findMany: jest.fn().mockResolvedValue([{ id: 'u-1' }]),
          count: jest.fn().mockResolvedValue(41),
        },
      };
      return { prisma, service: new CreditsService(prisma, undefined, { emit: jest.fn() } as any) };
    };

    it("lists a user's balances with their services", async () => {
      const { service, prisma } = reads();
      expect(await service.getUserBalances('user-1')).toEqual([{ id: 'bal-1' }]);
      expect(prisma.creditBalance.findMany).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
        include: { service: true },
      });
    });

    it('pages the usage history, newest first, twenty at a time by default', async () => {
      const { service, prisma } = reads();
      expect(await service.getUsageHistory('user-1', {})).toEqual({
        items: [{ id: 'u-1' }],
        total: 41,
      });
      expect(prisma.creditUsage.findMany).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
        orderBy: { createdAt: 'desc' },
        skip: 0,
        take: 20,
        include: { creditBalance: { include: { service: true } } },
      });
      expect(prisma.creditUsage.count).toHaveBeenCalledWith({ where: { userId: 'user-1' } });

      await service.getUsageHistory('user-1', {
        serviceId: 'svc-1',
        type: 'consume',
        page: 3,
        limit: 500,
      });
      expect(prisma.creditUsage.findMany.mock.calls[1][0]).toMatchObject({
        where: { userId: 'user-1', type: 'consume', creditBalance: { serviceId: 'svc-1' } },
        skip: 200,
        take: 100,
      });
    });

    it('lists balances a hundred at most, newest change first, and says how many pages there are', async () => {
      const { service, prisma } = reads();
      expect(await service.listBalances({})).toEqual({
        items: [{ id: 'bal-1' }],
        total: 41,
        page: 1,
        limit: 20,
        pages: 3,
      });
      expect(prisma.creditBalance.findMany).toHaveBeenCalledWith({
        where: {},
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        skip: 0,
        take: 20,
        include: { service: true },
      });

      const capped = await service.listBalances({
        userId: 'user-1',
        serviceId: 'svc-1',
        page: 2,
        limit: 500,
        sortBy: 'balance',
        sortOrder: 'asc',
      });
      expect(capped).toMatchObject({ page: 2, limit: 100, pages: 1 });
      expect(prisma.creditBalance.findMany.mock.calls[1][0]).toMatchObject({
        where: { userId: 'user-1', serviceId: 'svc-1' },
        skip: 100,
        take: 100,
      });
      expect(JSON.stringify(prisma.creditBalance.findMany.mock.calls[1][0].orderBy)).toContain(
        '"balance":"asc"',
      );
    });
  });
});
