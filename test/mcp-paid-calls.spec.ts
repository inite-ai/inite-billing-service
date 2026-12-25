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
  termsHash,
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
    [PAID_CALLS]: { max: { amount: max, unit: CREDIT_UNIT }, operationKey: key, ...extra },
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
            termsId: expect.stringMatching(/^t-[0-9a-f]{16}$/),
            termsHash: expect.stringMatching(/^[0-9a-f]{64}$/),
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

  it('uses tool errors for modern prepaid challenges and preserves the legacy error', async () => {
    const { service, credits } = build();
    const invoke = async (meta: any) =>
      JSON.parse((await service.handle('weather', caller, call(meta), '{}')).body);
    const modern = { ...DECLARED, 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
    const result = (await invoke(modern)).result;
    expect(result).toMatchObject({ resultType: 'complete', isError: true });
    const legacy = await invoke(DECLARED);
    expect(legacy.error.code).toBe(-32402);
    expect(result._meta[PAID_CALLS]).toEqual(legacy.error.data);
    expect((await invoke({ ...modern, ...pay('1') })).result._meta[PAID_CALLS].reason).toBe(
      'over_max',
    );
    expect(forward).not.toHaveBeenCalled();
    expect(credits.consume).not.toHaveBeenCalled();
  });

  it('does not consume credits while the tool awaits input', async () => {
    const { service, credits } = build();
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      result: { resultType: 'input_required', inputRequests: {} },
    });
    forward.mockResolvedValueOnce({ status: 200, contentType: 'application/json', body });
    const reply = await service.handle(
      'weather',
      caller,
      call({ ...DECLARED, ...pay(), 'io.modelcontextprotocol/protocolVersion': '2026-07-28' }),
      '{}',
    );
    expect(reply.body).toEqual(body);
    expect(credits.consume).not.toHaveBeenCalled();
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
        terms: [
          {
            method: 'prepaid',
            terms: {
              tool: 'forecast',
              argumentsHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
              amount: '2',
              currency: CREDIT_UNIT,
              payee: 'https://billing.inite.ai/mcp/s/weather',
              termsId: expect.stringMatching(/^t-[0-9a-f]{16}$/),
            },
            termsHashAlg: 'sha-256-jcs',
            termsHash: termsHash(error.data.terms[0].terms),
          },
        ],
      });
    });

    describe('the terms have a hash the caller can pay under', () => {
      const stated = async (opts: any = {}, meta: any = DECLARED) =>
        (await refused(meta, opts)).error.data.terms[0];

      it('reproduces the interest group’s four vectors', () => {
        // financial-services-interest-group issue 22. Parsed, never retyped:
        // vectors 2 and 3 differ only in Unicode normal form.
        const one = (payee: string) =>
          JSON.parse(
            `{"amount": "10.00", "currency": "USDC", "payee": "${payee}", "termsId": "t-1", "tool": "paid_lookup"}`,
          );
        expect(termsHash(one('alice.example'))).toBe(
          'fb8527c97ef028313b85610802fbbbd3fb6d766d218a9db4d3c2d2a95623bd6b',
        );
        expect(termsHash(one('Jos\\u00e9 Garc\\u00eda'))).toBe(
          '2d5a490017115d98e58fc72a17a4343cdeb34c3fd280355ecc5033a2e62d9683',
        );
        expect(termsHash(one('Jose\\u0301 Garci\\u0301a'))).toBe(
          '9848994c6dcd377b50791f1561aa567f5eb6656d02ef7a3fb517c87960d33b2f',
        );
        // Members sort by UTF-16 code units, not by code point.
        expect(termsHash(JSON.parse('{"\\ufffd": "bmp", "\\ud800\\udc00": "astral"}'))).toBe(
          '6323df20c5fd8bead9ae75c749749070c63f9c1f1f980486003305a9ca351e7a',
        );
      });

      it('gives the same terms for the same call, and others for another call or price', async () => {
        const first = await stated();
        expect(await stated()).toEqual(first);
        expect((await stated({ row: server({ creditsPerCall: 3 }) })).termsHash).not.toBe(
          first.termsHash,
        );

        const built = build();
        const other = await built.service.handle(
          'weather',
          caller,
          {
            ...call(DECLARED),
            params: { name: 'forecast', arguments: { city: 'Porto' }, _meta: DECLARED },
          },
          '{}',
        );
        expect(errorOf(other).data.terms[0].termsHash).not.toBe(first.termsHash);
      });

      it('charges a caller that names the terms in force, and says which on the statement', async () => {
        const { termsHash: named, terms } = await stated();
        const { service, credits } = build();
        upstream({ jsonrpc: '2.0', id: 7, result: { content: [{ type: 'text', text: 'sunny' }] } });
        const res = await service.handle(
          'weather',
          caller,
          call({ ...DECLARED, ...pay('5', 'key-1', { termsHash: named }) }),
          '{}',
        );
        expect(credits.consume).toHaveBeenCalledTimes(1);
        expect(JSON.parse(res.body).result._meta[PAID_CALLS]).toMatchObject({
          termsId: terms.termsId,
          termsHash: named,
        });
      });

      it('refuses a caller that names other terms: nothing runs and nothing is charged', async () => {
        // It read the price as 2; the price is 3 now, still under its ceiling of 5.
        const { termsHash: read } = await stated();
        const { error, credits } = await refused(
          { ...DECLARED, ...pay('5', 'key-1', { termsHash: read }) },
          { row: server({ creditsPerCall: 3 }) },
        );
        expect(error.code).toBe(-32402);
        expect(error.data.reason).toBe('terms_changed');
        expect(error.data.terms[0].terms.amount).toBe('3');
        expect(credits.consume).not.toHaveBeenCalled();
      });

      it('refuses a termsHash that is not a hash', async () => {
        const { error } = await refused({
          ...DECLARED,
          ...pay('5', 'key-1', { termsHash: 'abc' }),
        });
        expect(error.data.reason).toBe('invalid_payment');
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
        [PAID_CALLS]: { max: { amount: '5', unit: 'USD' }, operationKey: 'k' },
      });
      expect(usd.error.data.reason).toBe('unit_mismatch');
      forward.mockClear();
      const x402 = await refused({ ...DECLARED, ...pay('5', 'k', { method: 'x402' }) });
      expect(x402.error.data.reason).toBe('unsupported_method');
    });

    it('with an amount written as a number: refused, not rounded', async () => {
      const { error } = await refused({
        ...DECLARED,
        [PAID_CALLS]: { max: { amount: 5, unit: CREDIT_UNIT }, operationKey: 'k' },
      });

      expect(error.code).toBe(-32602);
      expect(error.data.reason).toBe('invalid_payment');
    });
  });

  describe('the authorisation as written', () => {
    const of = (v: any) => authorization({ params: { _meta: { [PAID_CALLS]: v } } });

    it('requires a single operationKey and refuses mixed or retired fields', () => {
      const max = { amount: '1', unit: CREDIT_UNIT };
      expect(of({ max, operationKey: 'one' })).toMatchObject({ operationKey: 'one' });
      expect(of({ max, idempotencyKey: 'one' })).toHaveProperty('invalid');
      expect(of({ max, operationKey: 'one', idempotencyKey: 'two' })).toHaveProperty('invalid');
    });

    it('needs a key, so that a retry can be recognised', () => {
      expect(of({ max: { amount: '1', unit: CREDIT_UNIT } })).toHaveProperty('invalid');
      expect(of({ max: { amount: '1', unit: CREDIT_UNIT }, operationKey: '' })).toHaveProperty(
        'invalid',
      );
    });

    it('takes a ceiling too large to count as a ceiling nothing exceeds', () => {
      const auth: any = of({
        max: { amount: '99999999999999999999', unit: CREDIT_UNIT },
        operationKey: 'k',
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
