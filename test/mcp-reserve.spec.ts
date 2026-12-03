import { McpProxyService } from '../src/mcp/mcp-proxy.service';
import { McpServersService } from '../src/mcp/mcp-servers.service';
import { CREDIT_UNIT, PAID_CALLS } from '../src/mcp/paid-calls';

const forward = jest.fn();
jest.mock('../src/workers/ssrf-guard', () => ({
  assertPublicUrl: jest.fn().mockResolvedValue({ ok: true, addresses: ['203.0.113.10'] }),
}));
jest.mock('../src/workers/pinned-post', () => ({
  postToPinnedAddress: (...args: any[]) => forward(...args),
}));

/**
 * The gateway used to check the balance, call the operator's server, then
 * charge. Twenty calls sent at once by a caller who could pay for two were
 * all answered. With MCP_RESERVE_BEFORE_CALL the credits are taken first.
 *
 * What must hold: no more calls reach the operator than the balance pays
 * for; a call the operator failed costs nothing; a tool has its own price.
 */
describe('MCP gateway: reserve before the call, a price per tool', () => {
  const server = (overrides: any = {}) => ({
    id: 'srv-1',
    serviceId: 'svc-a',
    slug: 'weather',
    name: 'Weather tools',
    upstreamUrl: 'https://tools.example.com/mcp',
    upstreamHeaders: {},
    isActive: true,
    pricingMode: 'per_call',
    creditsPerCall: 1,
    toolPrices: null,
    featureCode: null,
    requiredEntitlement: null,
    priceCode: null,
    ...overrides,
  });

  /** A balance that behaves like the ledger's: one caller at a time, never below zero. */
  const wallet = (start: number) => {
    let balance = start;
    const holds = new Map<
      string,
      { amount: number; settled: boolean; metadata: any; createdAt: Date }
    >();
    return {
      get balance() {
        return balance;
      },
      holds,
      getBalance: jest.fn(async () => ({ balance })),
      chargeByKey: jest.fn(async (_user: string, key: string) => {
        const row = holds.get(key);
        return row?.settled ? { metadata: row.metadata, createdAt: row.createdAt } : null;
      }),
      consume: jest.fn(async (d: any) => {
        const amount = d.amount ?? 3;
        if (d.idempotencyKey && holds.has(d.idempotencyKey)) {
          const earlier = holds.get(d.idempotencyKey)!;
          return earlier.settled
            ? {
                success: true,
                remainingBalance: balance,
                replayed: true,
                earlier: { metadata: earlier.metadata, createdAt: earlier.createdAt },
              }
            : { success: false, remainingBalance: balance, pending: true, error: 'in progress' };
        }
        if (balance < amount) {
          return { success: false, remainingBalance: balance, error: 'Insufficient credits' };
        }
        balance -= amount;
        if (d.idempotencyKey) {
          holds.set(d.idempotencyKey, {
            amount,
            settled: !d.hold,
            metadata: d.metadata ?? {},
            createdAt: new Date(),
          });
        }
        return { success: true, remainingBalance: balance, creditsCharged: amount };
      }),
      settleHold: jest.fn(async ({ idempotencyKey, amount }: any) => {
        const hold = holds.get(idempotencyKey);
        if (!hold || hold.settled) return false;
        if (amount !== undefined) {
          balance += hold.amount - amount;
          hold.amount = amount;
        }
        hold.settled = true;
        return true;
      }),
      releaseHold: jest.fn(async ({ idempotencyKey }: any) => {
        const hold = holds.get(idempotencyKey);
        if (!hold || hold.settled) return false;
        balance += hold.amount;
        holds.delete(idempotencyKey);
        return true;
      }),
    };
  };

  const build = (opts: { row?: any; start?: number; reserve?: boolean; paid?: boolean } = {}) => {
    const prisma: any = {
      mcpServer: { findFirst: jest.fn().mockResolvedValue(opts.row ?? server()) },
      mcpCall: { create: jest.fn().mockResolvedValue({ id: 'call-1' }) },
      meteredFeature: { findUnique: jest.fn().mockResolvedValue({ creditsPerUnit: '3' }) },
    };
    const credits = wallet(opts.start ?? 10);
    const config = {
      get: (k: string) =>
        k === 'MCP_RESERVE_BEFORE_CALL'
          ? String(opts.reserve ?? true)
          : k === 'MCP_PAID_CALLS_ENABLED'
            ? String(opts.paid ?? false)
            : undefined,
    };
    const service = new McpProxyService(
      prisma,
      credits as any,
      { getUserEntitlementsByUserId: jest.fn().mockResolvedValue([]) } as any,
      { createSession: jest.fn().mockResolvedValue({ checkoutUrl: 'https://app/c/1' }) } as any,
      config as any,
    );
    return { service, prisma, credits };
  };

  const caller = { userId: 'user-1', isService: false, roles: [] };
  const call = (name = 'forecast', meta?: any) => ({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name, ...(meta ? { _meta: meta } : {}) },
  });
  const paidMeta = (max: string, key: string) => ({
    'io.modelcontextprotocol/clientCapabilities': {
      extensions: { [PAID_CALLS]: { methods: ['prepaid'] } },
    },
    [PAID_CALLS]: { max: { amount: max, unit: CREDIT_UNIT }, idempotencyKey: key },
  });
  const ok = () => ({
    status: 200,
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, result: { content: [] } }),
    contentType: 'application/json',
  });
  const outcomes = (prisma: any) => prisma.mcpCall.create.mock.calls.map((c: any) => c[0].data);

  beforeEach(() => {
    forward.mockReset();
    forward.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 5));
      return ok();
    });
  });

  it('lets through only as many concurrent calls as the balance pays for', async () => {
    const { service, prisma, credits } = build({ start: 2 });

    const answers = await Promise.all(
      Array.from({ length: 20 }, () => service.handle('weather', caller, call(), '{}')),
    );

    expect(forward).toHaveBeenCalledTimes(2);
    expect(credits.balance).toBe(0);
    const logged = outcomes(prisma).map((o: any) => o.outcome);
    expect(logged.filter((o: string) => o === 'ok')).toHaveLength(2);
    expect(logged.filter((o: string) => o === 'denied')).toHaveLength(18);
    expect(logged).not.toContain('unpaid');
    expect(answers.filter((a) => JSON.parse(a.body).result.isError)).toHaveLength(18);
  });

  it('answered all twenty before, which is what the switch is for', async () => {
    const { service, prisma } = build({ start: 2, reserve: false });

    await Promise.all(
      Array.from({ length: 20 }, () => service.handle('weather', caller, call(), '{}')),
    );

    expect(forward).toHaveBeenCalledTimes(20);
    expect(outcomes(prisma).filter((o: any) => o.outcome === 'unpaid')).toHaveLength(18);
  });

  it('gives the credits back when the operator’s server fails', async () => {
    forward.mockResolvedValue({ status: 502, body: 'bad gateway', contentType: 'text/plain' });
    const { service, prisma, credits } = build({ start: 5 });

    const res = await service.handle('weather', caller, call(), '{}');

    expect(res.status).toBe(502);
    expect(credits.balance).toBe(5);
    expect(credits.holds.size).toBe(0);
    expect(outcomes(prisma)[0]).toMatchObject({ outcome: 'upstream_error', creditsCharged: 0 });
  });

  it('gives the credits back when the operator’s server does not answer at all', async () => {
    forward.mockRejectedValue(new Error('timeout'));
    const { service, credits } = build({ start: 5 });

    await service.handle('weather', caller, call(), '{}');

    expect(credits.balance).toBe(5);
  });

  it('logs a call whose hold was swept before the answer as unpaid, and charges nothing', async () => {
    const { service, prisma, credits } = build({ start: 5 });
    credits.settleHold.mockResolvedValue(false);

    await service.handle('weather', caller, call(), '{}');

    expect(outcomes(prisma)[0]).toMatchObject({ outcome: 'unpaid', creditsCharged: 0 });
  });

  it('charges each tool its own price, and the server’s price for the rest', async () => {
    const row = server({ creditsPerCall: 1, toolPrices: { report: 20 } });
    const { service, prisma, credits } = build({ row, start: 30 });

    await service.handle('weather', caller, call('forecast'), '{}');
    await service.handle('weather', caller, call('report'), '{}');

    expect(credits.balance).toBe(9);
    expect(outcomes(prisma).map((o: any) => o.creditsCharged)).toEqual([1, 20]);
  });

  it('refuses the dear tool to a caller who can only pay for the cheap one', async () => {
    const row = server({ creditsPerCall: 1, toolPrices: { report: 20 } });
    const { service, credits } = build({ row, start: 5 });

    const res = await service.handle('weather', caller, call('report'), '{}');

    expect(JSON.parse(res.body).result.isError).toBe(true);
    expect(forward).not.toHaveBeenCalled();
    expect(credits.balance).toBe(5);
  });

  it('ignores a price that is not a whole non-negative number, and names like "constructor"', async () => {
    const row = server({ creditsPerCall: 2, toolPrices: { forecast: -5, report: 1.5 } });
    const { service, credits } = build({ row, start: 10 });

    await service.handle('weather', caller, call('forecast'), '{}');
    await service.handle('weather', caller, call('report'), '{}');
    await service.handle('weather', caller, call('constructor'), '{}');

    expect(credits.balance).toBe(4);
  });

  it('shows each tool’s price in tools/list to a client that speaks paid-calls', async () => {
    forward.mockResolvedValue({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { tools: [{ name: 'forecast' }, { name: 'report' }] },
      }),
    });
    const row = server({ creditsPerCall: 1, toolPrices: { report: 20 } });
    const { service } = build({ row, paid: true });

    const res = await service.handle(
      'weather',
      caller,
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: paidMeta('1', 'k') } },
      '{}',
    );

    const prices = JSON.parse(res.body).result.tools.map(
      (t: any) => t._meta[PAID_CALLS].price.amount,
    );
    expect(prices).toEqual(['1', '20']);
  });

  describe('with a client that speaks paid-calls', () => {
    it('holds under the caller’s key and states the charge', async () => {
      const { service, credits } = build({ start: 5, paid: true });

      const res = await service.handle(
        'weather',
        caller,
        call('forecast', paidMeta('5', 'key-1')),
        '{}',
      );

      expect(JSON.parse(res.body).result._meta[PAID_CALLS]).toMatchObject({
        charged: { amount: '1', unit: CREDIT_UNIT },
        replayed: false,
      });
      expect(credits.balance).toBe(4);
      expect(credits.holds.get('mcp:srv-1:key-1')).toMatchObject({ settled: true });
    });

    it('gives the hold back when the upstream answers a JSON-RPC error', async () => {
      forward.mockResolvedValue({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ jsonrpc: '2.0', id: 7, error: { code: -32602, message: 'bad' } }),
      });
      const { service, credits } = build({ start: 5, paid: true });

      await service.handle('weather', caller, call('forecast', paidMeta('5', 'key-1')), '{}');

      expect(credits.balance).toBe(5);
      expect(credits.holds.size).toBe(0);
    });

    it('refuses a second call under a key whose first call is still running', async () => {
      const { service, credits } = build({ start: 5, paid: true });

      const [first, second] = await Promise.all([
        service.handle('weather', caller, call('forecast', paidMeta('5', 'key-1')), '{}'),
        service.handle('weather', caller, call('forecast', paidMeta('5', 'key-1')), '{}'),
      ]);

      expect(JSON.parse(first.body).result).toBeDefined();
      expect(JSON.parse(second.body).error.data).toMatchObject({ reason: 'invalid_payment' });
      expect(forward).toHaveBeenCalledTimes(1);
      expect(credits.balance).toBe(4);
    });

    it('charges a retry after the first call finished nothing more', async () => {
      const { service, credits } = build({ start: 5, paid: true });
      const once = () =>
        service.handle('weather', caller, call('forecast', paidMeta('5', 'key-1')), '{}');

      await once();
      const again = await once();

      expect(credits.balance).toBe(4);
      expect(JSON.parse(again.body).result._meta[PAID_CALLS].replayed).toBe(true);
    });

    it('does not run another call under a key that was charged for the first', async () => {
      const { service, credits } = build({ start: 5, paid: true });
      await service.handle('weather', caller, call('forecast', paidMeta('5', 'key-1')), '{}');
      forward.mockClear();

      const other = await service.handle(
        'weather',
        caller,
        {
          ...call('forecast', paidMeta('5', 'key-1')),
          params: { name: 'forecast', arguments: { city: 'Oslo' }, _meta: paidMeta('5', 'key-1') },
        },
        '{}',
      );

      expect(JSON.parse(other.body).error.data).toMatchObject({ reason: 'invalid_payment' });
      expect(forward).not.toHaveBeenCalled();
      expect(credits.balance).toBe(4);
    });

    it('does not repeat a call whose key is older than a key lives', async () => {
      const { service, credits } = build({ start: 5, paid: true });
      await service.handle('weather', caller, call('forecast', paidMeta('5', 'key-1')), '{}');
      credits.holds.get('mcp:srv-1:key-1')!.createdAt = new Date(Date.now() - 25 * 3600 * 1000);
      forward.mockClear();

      const late = await service.handle(
        'weather',
        caller,
        call('forecast', paidMeta('5', 'key-1')),
        '{}',
      );

      expect(JSON.parse(late.body).error.data).toMatchObject({ reason: 'invalid_payment' });
      expect(forward).not.toHaveBeenCalled();
      expect(credits.balance).toBe(4);
    });

    it('does not give back an earlier call’s charge when a retry’s upstream fails', async () => {
      const { service, credits } = build({ start: 5, paid: true });
      await service.handle('weather', caller, call('forecast', paidMeta('5', 'key-1')), '{}');
      forward.mockResolvedValue({ status: 502, body: '', contentType: 'text/plain' });

      await service.handle('weather', caller, call('forecast', paidMeta('5', 'key-1')), '{}');

      expect(credits.releaseHold).not.toHaveBeenCalled();
      expect(credits.balance).toBe(4);
    });

    it('refuses a price above the ceiling before anything is held', async () => {
      const row = server({ toolPrices: { report: 20 } });
      const { service, credits } = build({ row, start: 50, paid: true });

      const res = await service.handle(
        'weather',
        caller,
        call('report', paidMeta('5', 'key-1')),
        '{}',
      );

      expect(JSON.parse(res.body).error.data).toMatchObject({
        reason: 'over_max',
        price: { amount: '20' },
      });
      expect(credits.consume).not.toHaveBeenCalled();
    });
  });

  describe('topping up without a person', () => {
    const withX402 = (live: boolean) => {
      const prisma: any = {
        mcpServer: { findFirst: jest.fn().mockResolvedValue(server({ priceCode: 'credits-100' })) },
        mcpCall: { create: jest.fn().mockResolvedValue({ id: 'call-1' }) },
      };
      const x402 = {
        available: jest.fn().mockResolvedValue(live),
        urlFor: (id: string, t: string) => `https://billing/v1/x402/sessions/${id}?t=${t}`,
      };
      return new McpProxyService(
        prisma,
        wallet(0) as any,
        { getUserEntitlementsByUserId: jest.fn().mockResolvedValue([]) } as any,
        {
          createSession: jest
            .fn()
            .mockResolvedValue({ sessionId: 'o1', checkoutUrl: 'https://app/checkout/o1#t=tok' }),
        } as any,
        { get: (k: string) => (k === 'MCP_PAID_CALLS_ENABLED' ? 'true' : 'false') } as any,
        x402 as any,
      );
    };
    const refused = async (service: McpProxyService) =>
      JSON.parse(
        (await service.handle('weather', caller, call('forecast', paidMeta('5', 'key-1')), '{}'))
          .body,
      ).error.data;

    it('names the x402 address of the top-up when the rail is live', async () => {
      const data = await refused(withX402(true));

      expect(data.reason).toBe('insufficient_funds');
      expect(data.accepts[0]).toMatchObject({
        method: 'prepaid',
        topUpUrl: 'https://app/checkout/o1#t=tok',
        x402Url: 'https://billing/v1/x402/sessions/o1?t=tok',
      });
    });

    it('names only the page when it is not', async () => {
      const data = await refused(withX402(false));

      expect(data.accepts[0].topUpUrl).toBeDefined();
      expect(data.accepts[0].x402Url).toBeUndefined();
    });
  });

  describe('setting prices', () => {
    const servers = () => {
      const prisma: any = {
        mcpServer: {
          findUnique: jest.fn().mockResolvedValue(null),
          create: jest.fn(async ({ data }: any) => ({ id: 's', ...data })),
        },
      };
      return { prisma, service: new McpServersService(prisma) };
    };
    const input = (toolPrices: any, extra: any = {}) => ({
      slug: 'weather',
      name: 'Weather',
      upstreamUrl: 'https://tools.example.com/mcp',
      creditsPerCall: 1,
      toolPrices,
      ...extra,
    });

    it('keeps whole non-negative prices', async () => {
      const { service, prisma } = servers();

      await service.register('svc-a', input({ report: 20, ping: 0 }));

      expect(prisma.mcpServer.create.mock.calls[0][0].data.toolPrices).toEqual({
        report: 20,
        ping: 0,
      });
    });

    it.each([
      ['a negative price', { report: -1 }],
      ['a fraction', { report: 1.5 }],
      ['a string', { report: '20' }],
      ['a list', [20]],
    ])('refuses %s', async (_label, prices) => {
      const { service, prisma } = servers();

      await expect(service.register('svc-a', input(prices))).rejects.toThrow();
      expect(prisma.mcpServer.create).not.toHaveBeenCalled();
    });

    it('refuses prices beside a metered feature, which sets the rate itself', async () => {
      const { service } = servers();

      await expect(
        service.register('svc-a', input({ report: 20 }, { featureCode: 'ai.tokens' })),
      ).rejects.toThrow(/featureCode/);
    });
  });
  describe('a price that is a ceiling', () => {
    const says = (credits: string) =>
      forward.mockImplementation(async () => ({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          result: {
            content: [],
            _meta: { [PAID_CALLS]: { usage: { amount: credits, unit: CREDIT_UNIT } } },
          },
        }),
      }));
    const metered = () => server({ creditsPerCall: 5, usagePriced: true });

    it('holds the price and charges what the server said the call used', async () => {
      const { service, prisma, credits } = build({ row: metered() });
      says('2');

      await service.handle('weather', caller, call(), '{}');

      expect(credits.balance).toBe(8);
      expect(outcomes(prisma).at(-1)).toMatchObject({ outcome: 'ok', creditsCharged: 2 });
    });

    it('charges the price when the server says nothing, or more than the price', async () => {
      for (const claim of [null, '6', '-1', '1.5']) {
        const { service, credits } = build({ row: metered() });
        if (claim === null) forward.mockImplementation(async () => ok());
        else says(claim);
        await service.handle('weather', caller, call(), '{}');
        expect(credits.balance).toBe(5);
      }
    });

    it('charges the use without a hold too, and nothing for a call that used nothing', async () => {
      const { service, credits } = build({ row: metered(), reserve: false });
      says('2');
      await service.handle('weather', caller, call(), '{}');
      expect(credits.balance).toBe(8);

      says('0');
      await service.handle('weather', caller, call(), '{}');
      expect(credits.balance).toBe(8);
    });

    it('states the use in the charge statement of a client that speaks paid-calls', async () => {
      const { service, credits } = build({ row: metered(), paid: true });
      says('2');

      const res = await service.handle(
        'weather',
        caller,
        call('forecast', paidMeta('5', 'key-usage-1')),
        '{}',
      );

      expect(JSON.parse(res.body).result._meta[PAID_CALLS]).toMatchObject({
        charged: { amount: '2', unit: CREDIT_UNIT },
      });
      expect(credits.balance).toBe(8);
    });

    it('ignores what the server says on a server whose prices are exact', async () => {
      const { service, credits } = build({ row: server({ creditsPerCall: 5 }) });
      says('0');
      await service.handle('weather', caller, call(), '{}');
      expect(credits.balance).toBe(5);
    });
  });
});
