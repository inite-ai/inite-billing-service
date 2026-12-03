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

    it('is not charged again when the agent sends it twice at once: the second answer is withheld', async () => {
      const { service, prisma } = build({
        credits: {
          consume: jest
            .fn()
            .mockResolvedValue({ success: true, remainingBalance: 8, replayed: true }),
        },
      });

      const res = await service.handle('weather', caller, call(), '{}');

      expect(JSON.parse(res.body).result).toBeUndefined();
      expect(errorOf(res).data.reason).toBe('key_used');
      // The revenue report counts the charge once.
      expect(outcome(prisma)).toMatchObject({ outcome: 'unpaid', creditsCharged: 0 });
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
   * A key pays for one call, once. Before this a charged key was a free pass:
   * any call to the server went through under it, and the same call ran again
   * and again for the one charge.
   */
  describe('a key that was already charged', () => {
    const tool = (name: string, args?: unknown) => ({
      server: 'srv-1',
      method: 'tools/call',
      params: { name, ...(args === undefined ? {} : { arguments: args }) },
    });
    const digest = callDigest(tool('forecast'));
    const charged = (metadata: any, ageSeconds = 60) => ({
      metadata,
      amount: 2,
      createdAt: new Date(Date.now() - ageSeconds * 1000),
    });
    const refused = async (earlier: any) => {
      const built = build({ credits: { chargeByKey: jest.fn().mockResolvedValue(earlier) } });
      const res = await built.service.handle('weather', caller, call(), '{}');
      expect(forward).not.toHaveBeenCalled();
      expect(built.credits.consume).not.toHaveBeenCalled();
      expect(errorOf(res).data.reason).toBe('key_used');
      return errorOf(res).data;
    };

    it('records what the call was with the charge', async () => {
      const { service, credits } = build();
      await service.handle('weather', caller, call(), '{}');
      expect(credits.consume.mock.calls[0][0].metadata.callDigest).toBe(digest);
      expect(credits.chargeByKey).toHaveBeenCalledWith('user-1', 'mcp:srv-1:key-1');
    });

    it('does not run the same call again, and says what the key was charged', async () => {
      const data = await refused(charged({ callDigest: digest }));
      expect(data).toMatchObject({
        sameCall: true,
        charged: { amount: '2', unit: 'ai.inite/credit' },
      });
      expect(typeof data.chargedAt).toBe('string');
    });

    it('does not run another tool, or other arguments, under it', async () => {
      for (const other of [tool('dear-tool'), tool('forecast', { a: 1 })]) {
        const data = await refused(charged({ callDigest: callDigest(other) }));
        expect(data.sameCall).toBe(false);
        expect(data.detail).toMatch(/another call/);
        // What another call was charged is not this caller's question to ask by guessing.
        expect(data.charged).toBeUndefined();
      }
    });

    it('does not open again however old the charge is', async () => {
      expect((await refused(charged({ callDigest: digest }, 400 * 24 * 3600))).sameCall).toBe(true);
      // A charge from before digests were recorded is a charge all the same.
      expect((await refused(charged({}))).sameCall).toBe(false);
    });

    it('withholds the answer of a second call sent at the same moment', async () => {
      // Both passed the look before the work; the ledger charged the other one.
      const { service, prisma } = build({
        credits: {
          consume: jest.fn().mockResolvedValue({
            success: true,
            remainingBalance: 8,
            replayed: true,
            earlier: charged({ callDigest: callDigest(tool('other')) }),
          }),
        },
      });
      const res = await service.handle('weather', caller, call(), '{}');
      expect(JSON.parse(res.body).result).toBeUndefined();
      expect(errorOf(res).data.reason).toBe('key_used');
      expect(outcome(prisma)).toMatchObject({ outcome: 'unpaid', creditsCharged: 0 });
    });

    it('is the same digest whatever order the arguments came in', () => {
      expect(callDigest(tool('t', { a: 1, b: [1, { d: 2, c: 3 }] }))).toBe(
        callDigest(tool('t', { b: [1, { c: 3, d: 2 }], a: 1 })),
      );
      expect(callDigest(tool('t', { a: 1 }))).not.toBe(callDigest(tool('t', { a: 2 })));
    });

    it('tells apart calls that are not tool calls, and ignores _meta', () => {
      const read = (uri: string, meta?: unknown) =>
        callDigest({
          server: 's',
          method: 'resources/read',
          params: { uri, ...(meta ? { _meta: meta } : {}) },
        });
      expect(read('file:///a')).not.toBe(read('file:///b'));
      expect(read('file:///a')).toBe(read('file:///a', { 'ai.inite/paid-calls': { max: 1 } }));
      expect(read('file:///a')).not.toBe(
        callDigest({ server: 's', method: 'prompts/get', params: { uri: 'file:///a' } }),
      );
    });
  });

  /**
   * MCP's HTTP transport lets a server answer with an event stream, and the
   * gateway asks for either. An answer in a stream is read like any other:
   * before this an error inside one was charged, and a result got no statement.
   */
  describe('an answer that comes as an event stream', () => {
    const stream = (message: unknown) => ({
      status: 200,
      contentType: 'text/event-stream',
      body: `event: message\nid: 1\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}\n\nevent: message\nid: 2\ndata: ${JSON.stringify(message)}\n\n`,
    });

    it('is not charged when it carries a JSON-RPC error', async () => {
      forward.mockResolvedValue(
        stream({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'no' } }),
      );
      const { service, credits, prisma } = build();
      await service.handle('weather', caller, call(), '{}');
      expect(credits.consume).not.toHaveBeenCalled();
      expect(outcome(prisma).outcome).toBe('upstream_error');
    });

    it('gets the charge statement in the event that carries the result', async () => {
      forward.mockResolvedValue(
        stream({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'sunny' }] } }),
      );
      const { service } = build();
      const res = await service.handle('weather', caller, call(), '{}');
      const events = res.body.split('\n\n').filter(Boolean);
      expect(events).toHaveLength(2);
      expect(events[0]).toContain('notifications/progress');
      const data = events[1].split('\n').find((l: string) => l.startsWith('data: '))!;
      expect(events[1]).toContain('id: 2');
      expect(JSON.parse(data.slice(6)).result._meta[PAID_CALLS].charged.amount).toBe('2');
    });

    it('is not charged when no JSON-RPC result can be found in it', async () => {
      forward.mockResolvedValue({
        status: 200,
        contentType: 'text/plain',
        body: 'gateway timeout',
      });
      const { service, credits, prisma } = build();
      await service.handle('weather', caller, call(), '{}');
      expect(credits.consume).not.toHaveBeenCalled();
      expect(outcome(prisma).detail).toMatch(/not a JSON-RPC result/);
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
