jest.mock('../src/workers/ssrf-guard', () => ({
  assertPublicUrl: jest.fn().mockResolvedValue({ ok: true, addresses: ['93.184.216.34'] }),
}));
jest.mock('../src/workers/pinned-post', () => ({
  postToPinnedAddress: jest.fn(),
}));

import { McpProxyService } from '../src/mcp/mcp-proxy.service';
import {
  PAID_CALLS,
  CREDIT_UNIT,
  authorization,
  callDigest,
  declared,
} from '../src/mcp/paid-calls';
import { postToPinnedAddress } from '../src/workers/pinned-post';

const forward = postToPinnedAddress as jest.Mock;

/**
 * The paid-calls extension on the gateway.
 *
 * A host that lets an agent spend needs two things the gateway did not give
 * it: a ceiling it sets per call that the server is bound by, and a statement
 * of what each call cost. And an agent retries on its own, so a call it sends
 * twice must be charged once. These are the properties; the wire shapes are
 * seps/0000-paid-calls.md in inite-ai/mcp-metered-execution.
 *
 * Nothing here may change the gateway for a client that did not ask for it.
 */
describe('MCP gateway: paid calls', () => {
  const server = (overrides: any = {}) => ({
    id: 'srv-1',
    serviceId: 'svc-a',
    slug: 'weather',
    name: 'Weather tools',
    upstreamUrl: 'https://tools.example.com/mcp',
    upstreamHeaders: {},
    isActive: true,
    pricingMode: 'per_call',
    creditsPerCall: 2,
    featureCode: null,
    requiredEntitlement: null,
    priceCode: 'credits-100',
    ...overrides,
  });

  const build = (
    opts: { row?: any; enabled?: boolean; credits?: any; env?: Record<string, string> } = {},
  ) => {
    const prisma: any = {
      mcpServer: { findFirst: jest.fn().mockResolvedValue(opts.row ?? server()) },
      mcpCall: { create: jest.fn().mockResolvedValue({ id: 'call-1' }) },
      meteredFeature: { findUnique: jest.fn().mockResolvedValue({ creditsPerUnit: '3' }) },
    };
    const credits = {
      getBalance: jest.fn().mockResolvedValue({ balance: 10 }),
      chargeByKey: jest.fn().mockResolvedValue(null),
      consume: jest.fn().mockResolvedValue({ success: true, remainingBalance: 8 }),
      ...opts.credits,
    };
    const checkout = {
      createSession: jest.fn().mockResolvedValue({ checkoutUrl: 'https://app/checkout/o1' }),
    };
    const config = {
      get: (k: string) =>
        k === 'MCP_PAID_CALLS_ENABLED' ? String(opts.enabled ?? true) : opts.env?.[k],
    };
    const service = new McpProxyService(
      prisma,
      credits as any,
      { getUserEntitlementsByUserId: jest.fn().mockResolvedValue([]) } as any,
      checkout as any,
      config as any,
    );
    return { service, prisma, credits, checkout };
  };

  const caller = { userId: 'user-1', isService: false, roles: [] };
  const DECLARED = {
    'io.modelcontextprotocol/clientCapabilities': {
      extensions: { [PAID_CALLS]: { methods: ['prepaid'] } },
    },
  };
  const pay = (max = '5', key = 'key-1', extra: any = {}) => ({
    [PAID_CALLS]: { max: { amount: max, unit: CREDIT_UNIT }, idempotencyKey: key, ...extra },
  });
  const call = (meta: any = { ...DECLARED, ...pay() }) => ({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'forecast', _meta: meta },
  });
  const upstream = (message: any) =>
    forward.mockResolvedValue({
      status: 200,
      body: JSON.stringify(message),
      contentType: 'application/json',
    });
  const outcome = (prisma: any) => prisma.mcpCall.create.mock.calls[0][0].data;
  const errorOf = (res: any) => JSON.parse(res.body).error;

  beforeEach(() => {
    forward.mockReset();
    upstream({ jsonrpc: '2.0', id: 7, result: { content: [{ type: 'text', text: 'sunny' }] } });
  });

  describe('a client that did not ask for it', () => {
    it('gets the gateway as it was when the switch is off, whatever it declared', async () => {
      const { service, credits } = build({ enabled: false });

      const res = await service.handle('weather', caller, call(), '{}');

      expect(JSON.parse(res.body).result._meta).toBeUndefined();
      expect(credits.consume.mock.calls[0][0].idempotencyKey).toBeUndefined();
    });

    it('gets the gateway as it was when it declared nothing', async () => {
      const { service } = build({
        credits: { getBalance: jest.fn().mockResolvedValue({ balance: 0 }) },
      });

      const res = await service.handle('weather', caller, call({}), '{}');

      // The refusal a model can read, not the error a host handles.
      expect(JSON.parse(res.body).result.isError).toBe(true);
    });

    it('is not remembered from one request to the next: the gateway keeps no session', () => {
      expect(declared({ method: 'tools/call', params: {} })).toBe(false);
      expect(
        declared({
          method: 'initialize',
          params: { capabilities: { extensions: { [PAID_CALLS]: {} } } },
        }),
      ).toBe(true);
    });
  });

  describe('what a client can read before it spends', () => {
    it('is told at the handshake that this server charges, and in what', async () => {
      const { service } = build();
      upstream({ jsonrpc: '2.0', id: 1, result: { capabilities: { tools: {} } } });

      const res = await service.handle(
        'weather',
        caller,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { capabilities: { extensions: { [PAID_CALLS]: {} } } },
        },
        '{}',
      );

      expect(JSON.parse(res.body).result.capabilities).toEqual({
        tools: {},
        extensions: {
          [PAID_CALLS]: { units: [CREDIT_UNIT], methods: ['prepaid'], keyLifetime: 86400 },
        },
      });
    });

    it('sees the price on every tool, and the listing stays free', async () => {
      const { service, credits } = build();
      upstream({
        jsonrpc: '2.0',
        id: 2,
        result: { tools: [{ name: 'forecast' }, { name: 'radar', _meta: { theirs: 1 } }] },
      });

      const res = await service.handle(
        'weather',
        caller,
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: DECLARED } },
        '{}',
      );

      const price = {
        price: { amount: '2', unit: CREDIT_UNIT },
        basis: 'fixed',
        chargesErrors: true,
      };
      expect(JSON.parse(res.body).result.tools).toEqual([
        { name: 'forecast', _meta: { [PAID_CALLS]: price } },
        { name: 'radar', _meta: { theirs: 1, [PAID_CALLS]: price } },
      ]);
      expect(credits.consume).not.toHaveBeenCalled();
    });

    it('leaves an answer it cannot read exactly as the upstream sent it', async () => {
      const { service } = build();
      forward.mockResolvedValue({
        status: 200,
        body: 'event: message\ndata: {}\n\n',
        contentType: 'text/event-stream',
      });

      const res = await service.handle(
        'weather',
        caller,
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: DECLARED } },
        '{}',
      );

      expect(res.body).toBe('event: message\ndata: {}\n\n');
    });
  });

  describe('a call that is paid for', () => {
    it('is charged once under the caller’s key and says what it cost', async () => {
      const { service, credits, prisma } = build();

      const res = await service.handle('weather', caller, call(), '{}');

      expect(credits.consume).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          amount: 2,
          idempotencyKey: 'mcp:srv-1:key-1',
        }),
      );
      expect(JSON.parse(res.body).result).toEqual({
        content: [{ type: 'text', text: 'sunny' }],
        _meta: {
          [PAID_CALLS]: {
            charged: { amount: '2', unit: CREDIT_UNIT },
            chargeId: 'call-1',
            method: 'prepaid',
            replayed: false,
          },
        },
      });
      expect(outcome(prisma)).toMatchObject({ outcome: 'ok', creditsCharged: 2 });
    });

    it('is not charged again when the agent sends it twice', async () => {
      const { service, prisma } = build({
        credits: {
          consume: jest
            .fn()
            .mockResolvedValue({ success: true, remainingBalance: 8, replayed: true }),
        },
      });

      const res = await service.handle('weather', caller, call(), '{}');

      expect(JSON.parse(res.body).result._meta[PAID_CALLS].replayed).toBe(true);
      // The revenue report counts the charge once.
      expect(outcome(prisma)).toMatchObject({
        outcome: 'ok',
        creditsCharged: 0,
        detail: 'replayed',
      });
    });

    it('is not charged when the upstream answered with a JSON-RPC error', async () => {
      const { service, credits, prisma } = build();
      upstream({ jsonrpc: '2.0', id: 7, error: { code: -32602, message: 'no such tool' } });

      const res = await service.handle('weather', caller, call(), '{}');

      expect(credits.consume).not.toHaveBeenCalled();
      expect(errorOf(res).code).toBe(-32602);
      expect(outcome(prisma).outcome).toBe('upstream_error');
    });

    it('reports nothing charged, honestly, when the charge lost a race', async () => {
      const { service, prisma } = build({
        credits: {
          consume: jest.fn().mockResolvedValue({
            success: false,
            remainingBalance: 0,
            error: 'Insufficient credits',
          }),
        },
      });

      const res = await service.handle('weather', caller, call(), '{}');

      expect(JSON.parse(res.body).result._meta[PAID_CALLS].charged.amount).toBe('0');
      expect(outcome(prisma).outcome).toBe('unpaid');
    });
  });

  /**
   * A key stands for one call, for a day. Before this a charged key was a
   * free pass: any call to the server went through under it, for as long as
   * the ledger kept the row.
   */
  describe('a key that was already charged', () => {
    const digest = callDigest({ server: 'srv-1', tool: 'forecast', arguments: undefined });
    const charged = (metadata: any, ageSeconds = 60) => ({
      metadata,
      createdAt: new Date(Date.now() - ageSeconds * 1000),
    });
    const refused = async (earlier: any, env?: Record<string, string>) => {
      const built = build({
        env,
        credits: { chargeByKey: jest.fn().mockResolvedValue(earlier) },
      });
      const res = await built.service.handle('weather', caller, call(), '{}');
      expect(forward).not.toHaveBeenCalled();
      expect(built.credits.consume).not.toHaveBeenCalled();
      expect(errorOf(res).data.reason).toBe('invalid_payment');
      return errorOf(res).data.detail as string;
    };

    it('records what the call was with the charge', async () => {
      const { service, credits } = build();
      await service.handle('weather', caller, call(), '{}');
      expect(credits.consume.mock.calls[0][0].metadata.callDigest).toBe(digest);
      expect(credits.chargeByKey).toHaveBeenCalledWith('user-1', 'mcp:srv-1:key-1');
    });

    it('answers the same call again without charging', async () => {
      const { service } = build({
        credits: {
          chargeByKey: jest.fn().mockResolvedValue(charged({ callDigest: digest })),
          consume: jest.fn().mockResolvedValue({
            success: true,
            remainingBalance: 8,
            replayed: true,
            earlier: charged({ callDigest: digest }),
          }),
        },
      });
      const res = await service.handle('weather', caller, call(), '{}');
      expect(JSON.parse(res.body).result._meta[PAID_CALLS].replayed).toBe(true);
    });

    it('does not run another tool, or other arguments, under it', async () => {
      expect(
        await refused(
          charged({
            callDigest: callDigest({ server: 'srv-1', tool: 'dear-tool', arguments: undefined }),
          }),
        ),
      ).toMatch(/another call/);
      expect(
        await refused(
          charged({
            callDigest: callDigest({ server: 'srv-1', tool: 'forecast', arguments: { a: 1 } }),
          }),
        ),
      ).toMatch(/another call/);
    });

    it('does not run the same call after a key’s lifetime, a day unless set', async () => {
      expect(await refused(charged({ callDigest: digest }, 25 * 3600))).toMatch(/too old/);
      expect(
        await refused(charged({ callDigest: digest }, 600), { MCP_KEY_LIFETIME_SECONDS: '300' }),
      ).toMatch(/too old/);
      // A charge from before digests were recorded lives as long, and no longer.
      expect(await refused(charged({}, 25 * 3600))).toMatch(/too old/);
    });

    it('still honours a charge made before digests were recorded, while it is fresh', async () => {
      const { service } = build({
        credits: {
          chargeByKey: jest.fn().mockResolvedValue(charged({})),
          consume: jest
            .fn()
            .mockResolvedValue({ success: true, remainingBalance: 8, replayed: true }),
        },
      });
      const res = await service.handle('weather', caller, call(), '{}');
      expect(JSON.parse(res.body).result._meta[PAID_CALLS].replayed).toBe(true);
    });

    it('withholds the answer of a second, different call sent at the same moment', async () => {
      // Both passed the look before the work; the ledger charged the other one.
      const { service, prisma } = build({
        credits: {
          consume: jest.fn().mockResolvedValue({
            success: true,
            remainingBalance: 8,
            replayed: true,
            earlier: charged({
              callDigest: callDigest({ server: 'srv-1', tool: 'other', arguments: undefined }),
            }),
          }),
        },
      });
      const res = await service.handle('weather', caller, call(), '{}');
      expect(JSON.parse(res.body).result).toBeUndefined();
      expect(errorOf(res).data.reason).toBe('invalid_payment');
      expect(outcome(prisma)).toMatchObject({ outcome: 'unpaid', creditsCharged: 0 });
    });

    it('is the same digest whatever order the arguments came in', () => {
      expect(
        callDigest({ server: 's', tool: 't', arguments: { a: 1, b: [1, { d: 2, c: 3 }] } }),
      ).toBe(callDigest({ server: 's', tool: 't', arguments: { b: [1, { c: 3, d: 2 }], a: 1 } }));
      expect(callDigest({ server: 's', tool: 't', arguments: {} })).toBe(
        callDigest({ server: 's', tool: 't', arguments: undefined }),
      );
      expect(callDigest({ server: 's', tool: 't', arguments: { a: 1 } })).not.toBe(
        callDigest({ server: 's', tool: 't', arguments: { a: 2 } }),
      );
    });
  });

  describe('a call that is not paid for never reaches the operator', () => {
    const refused = async (meta: any, opts: any = {}) => {
      const built = build(opts);
      const res = await built.service.handle('weather', caller, call(meta), '{}');
      expect(forward).not.toHaveBeenCalled();
      expect(built.credits.consume).not.toHaveBeenCalled();
      expect(outcome(built.prisma).outcome).toBe('denied');
      return { ...built, error: errorOf(res) };
    };

    it('without an authorisation: the terms come back', async () => {
      const { error } = await refused(DECLARED);

      expect(error.code).toBe(-32402);
      expect(error.data).toEqual({
        reason: 'payment_required',
        price: { amount: '2', unit: CREDIT_UNIT },
        basis: 'fixed',
        accepts: [{ method: 'prepaid' }],
      });
    });

    it('when the price is above the caller’s ceiling', async () => {
      const { error } = await refused({ ...DECLARED, ...pay('1') });
      expect(error.data.reason).toBe('over_max');
    });

    it('when the ceiling is a fraction below the price: it is not rounded up', async () => {
      const { error } = await refused({ ...DECLARED, ...pay('1.99') });
      expect(error.data.reason).toBe('over_max');
    });

    it('when the balance is short: with the balance and somewhere to top up', async () => {
      const { error, checkout } = await refused(
        { ...DECLARED, ...pay() },
        { credits: { getBalance: jest.fn().mockResolvedValue({ balance: 1 }) } },
      );

      expect(error.data.reason).toBe('insufficient_funds');
      expect(error.data.accepts).toEqual([
        {
          method: 'prepaid',
          balance: { amount: '1', unit: CREDIT_UNIT },
          topUpUrl: 'https://app/checkout/o1',
        },
      ]);
      expect(checkout.createSession).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({ priceCode: 'credits-100' }),
        undefined,
        undefined,
        'svc-a',
      );
    });

    it('in another unit, or by a method the gateway does not take', async () => {
      const usd = await refused({
        ...DECLARED,
        [PAID_CALLS]: { max: { amount: '5', unit: 'USD' }, idempotencyKey: 'k' },
      });
      expect(usd.error.data.reason).toBe('unit_mismatch');
      forward.mockClear();
      const x402 = await refused({ ...DECLARED, ...pay('5', 'k', { method: 'x402' }) });
      expect(x402.error.data.reason).toBe('unsupported_method');
    });

    it('with an amount written as a number: refused, not rounded', async () => {
      const { error } = await refused({
        ...DECLARED,
        [PAID_CALLS]: { max: { amount: 5, unit: CREDIT_UNIT }, idempotencyKey: 'k' },
      });

      expect(error.code).toBe(-32602);
      expect(error.data.reason).toBe('invalid_payment');
    });
  });

  describe('the authorisation as written', () => {
    const of = (v: any) => authorization({ params: { _meta: { [PAID_CALLS]: v } } });

    it('needs a key, so that a retry can be recognised', () => {
      expect(of({ max: { amount: '1', unit: CREDIT_UNIT } })).toHaveProperty('invalid');
      expect(of({ max: { amount: '1', unit: CREDIT_UNIT }, idempotencyKey: '' })).toHaveProperty(
        'invalid',
      );
    });

    it('takes a ceiling too large to count as a ceiling nothing exceeds', () => {
      const auth: any = of({
        max: { amount: '99999999999999999999', unit: CREDIT_UNIT },
        idempotencyKey: 'k',
      });
      expect(auth.maxCredits).toBe(Number.MAX_SAFE_INTEGER);
    });

    it('is absent when the request does not carry one', () => {
      expect(authorization({ params: {} })).toBeNull();
    });
  });

  it('a server that charges nothing asks for no authorisation', async () => {
    const { service, credits } = build({ row: server({ creditsPerCall: 0 }) });

    const res = await service.handle('weather', caller, call(DECLARED), '{}');

    expect(forward).toHaveBeenCalled();
    expect(credits.consume).not.toHaveBeenCalled();
    expect(JSON.parse(res.body).result._meta).toBeUndefined();
  });
});
