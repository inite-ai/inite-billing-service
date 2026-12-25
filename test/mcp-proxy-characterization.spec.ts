jest.mock('../src/workers/ssrf-guard', () => ({
  assertPublicUrl: jest.fn().mockResolvedValue({ ok: true, addresses: ['93.184.216.34'] }),
}));
jest.mock('../src/workers/pinned-post', () => ({
  postToPinnedAddress: jest.fn(),
}));

import { McpProxyService, mcpRequestHeaders } from '../src/mcp/mcp-proxy.service';
import {
  CLIENT_CAPABILITIES,
  CREDIT_UNIT,
  MCP_VERSION,
  PAID_CALLS,
  PROTOCOL_VERSION,
} from '../src/mcp/paid-calls';
import * as signedTerms from '../src/mcp/signed-terms';
import { X402_PAYMENT, usdcUnit } from '../src/mcp/mcp-x402-calls';
import { postToPinnedAddress } from '../src/workers/pinned-post';

const forward = postToPinnedAddress as jest.Mock;

/**
 * The gateway's behaviour on the paths the other suites pass by, written down
 * before its service was split into parts: what is answered, what is charged,
 * held, given back and logged, and in which order the ledger and the
 * operator's server are asked. Nothing here says what the gateway should do,
 * only what it does.
 */
describe('MCP gateway: behaviour pinned before the split', () => {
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
    priceCode: null,
    ...overrides,
  });

  const OFFER = {
    payTo: '0x00000000000000000000000000000000000000aa',
    perCredit: 10_000n,
    relayer: {},
    scheme: 'exact',
  };
  /** The x402 collaborator, replaced: the gateway's own part is what is read here. */
  const x402Calls = (overrides: any = {}) => ({
    offer: jest.fn().mockResolvedValue(OFFER),
    accepts: jest.fn((offer: any, amount: bigint) => ({
      scheme: offer.scheme,
      network: 'eip155:8453',
      asset: '0xusdc',
      payTo: offer.payTo,
      amount: amount.toString(),
    })),
    required: jest.fn((_offer: any, amount: bigint, tool: string, error?: string) => ({
      x402Version: 2,
      ...(error ? { error } : {}),
      resource: { tool },
      accepts: [{ amount: amount.toString() }],
      extensions: { own: true },
    })),
    seen: jest.fn().mockResolvedValue(false),
    begin: jest.fn(),
    release: jest.fn().mockResolvedValue(undefined),
    settle: jest.fn(),
    response: jest.fn((r: any) => ({ ...r, network: 'eip155:8453' })),
    ...overrides,
  });

  const build = (
    opts: {
      row?: any;
      env?: Record<string, string>;
      credits?: any;
      checkout?: any;
      entitlements?: any;
      x402?: any;
      calls?: any;
      noConfig?: boolean;
    } = {},
  ) => {
    const order: string[] = [];
    const step =
      (name: string, impl: (...args: any[]) => any) =>
      async (...args: any[]) => {
        order.push(name);
        return impl(...args);
      };
    const prisma: any = {
      mcpServer: { findFirst: jest.fn().mockResolvedValue(opts.row ?? server()) },
      mcpCall: {
        create: jest.fn(step('log', () => ({ id: 'call-1' }))),
      },
      meteredFeature: { findUnique: jest.fn().mockResolvedValue({ creditsPerUnit: '2.5' }) },
    };
    const credits = {
      getBalance: jest.fn(step('balance', () => ({ balance: 10 }))),
      chargeByKey: jest.fn(step('look', () => null)),
      consume: jest.fn(
        step('consume', () => ({ success: true, remainingBalance: 8, creditsCharged: 2 })),
      ),
      settleHold: jest.fn(step('settle', () => true)),
      releaseHold: jest.fn(step('release', () => true)),
      ...opts.credits,
    };
    const checkout = {
      createSession: jest
        .fn()
        .mockResolvedValue({ sessionId: 'o1', checkoutUrl: 'https://app/checkout/o1#t=tok' }),
      ...opts.checkout,
    };
    const entitlements = {
      getUserEntitlementsByUserId: jest.fn().mockResolvedValue([]),
      ...opts.entitlements,
    };
    const config = { get: (k: string) => opts.env?.[k] };
    const service = new McpProxyService(
      prisma,
      credits as any,
      entitlements as any,
      checkout as any,
      opts.noConfig ? undefined : (config as any),
      opts.x402,
      opts.calls,
    );
    forward.mockImplementation(
      step('upstream', () => ({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          result: { content: [{ type: 'text', text: 'sunny' }] },
        }),
      })),
    );
    return { service, prisma, credits, checkout, order };
  };

  const caller = { userId: 'user-1', isService: false, roles: [] };
  const PAID = { MCP_PAID_CALLS_ENABLED: 'true' };
  const RESERVED = { ...PAID, MCP_RESERVE_BEFORE_CALL: 'true' };
  const declares = (methods: string[] = ['prepaid']) => ({
    [CLIENT_CAPABILITIES]: { extensions: { [PAID_CALLS]: { methods } } },
  });
  const pays = (max = '5', key = 'key-1', extra: any = {}) => ({
    [PAID_CALLS]: { max: { amount: max, unit: CREDIT_UNIT }, operationKey: key, ...extra },
  });
  const call = (meta?: any, name = 'forecast') => ({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name, ...(meta ? { _meta: meta } : {}) },
  });
  const paidCall = (extra: any = {}) => call({ ...declares(), ...pays(), ...extra });
  const logged = (prisma: any) => prisma.mcpCall.create.mock.calls.map((c: any) => c[0].data);
  const upstreamAnswers = (answer: any) => forward.mockResolvedValue(answer);

  beforeEach(() => forward.mockReset());

  describe('the gateway as it was', () => {
    it('logs a free method the upstream refused as an upstream error, and relays it', async () => {
      const { service, prisma, credits } = build({ noConfig: true });
      upstreamAnswers({ status: 500, contentType: 'text/plain', body: 'down' });

      const res = await service.handle('weather', caller, { id: 1, method: 'tools/list' }, '{}');

      expect(res).toEqual({ status: 500, contentType: 'text/plain', body: 'down' });
      expect(logged(prisma)).toEqual([
        {
          mcpServerId: 'srv-1',
          userId: 'user-1',
          method: 'tools/list',
          toolName: null,
          outcome: 'upstream_error',
          creditsCharged: 0,
          latencyMs: expect.any(Number),
          detail: null,
        },
      ]);
      expect(credits.consume).not.toHaveBeenCalled();
    });

    it('bills a message that names no method at the server’s price, as "unknown"', async () => {
      const { service, prisma, credits, order } = build({ noConfig: true });

      const res = await service.handle('weather', caller, { id: 1, method: 5 }, '{"raw":1}');

      expect(res.status).toBe(200);
      expect(order).toEqual(['balance', 'upstream', 'consume', 'log']);
      expect(credits.consume).toHaveBeenCalledWith({
        userId: 'user-1',
        serviceId: 'svc-a',
        amount: 2,
        description: 'MCP call to Weather tools',
        metadata: { via: 'mcp-gateway', mcpServerId: 'srv-1', slug: 'weather' },
      });
      expect(logged(prisma)[0]).toMatchObject({
        method: 'unknown',
        toolName: null,
        outcome: 'ok',
        creditsCharged: 2,
      });
    });

    it('rounds a metered feature’s rate up, and charges one unit of the feature', async () => {
      const { service, credits, order } = build({
        noConfig: true,
        row: server({ featureCode: 'forecasts', toolPrices: { forecast: 9 } }),
        credits: { getBalance: jest.fn().mockResolvedValue({ balance: 2 }) },
      });

      const res = await service.handle('weather', caller, call(), '{}');

      // 2.5 a unit is 3 to the check before the call: a balance of 2 is refused.
      expect(JSON.parse(res.body).result.content[0].text).toBe(
        'This call costs 3 credit(s) and the account has 2.',
      );
      expect(JSON.parse(res.body).result.structuredContent).toBeUndefined();
      expect(order).toEqual(['log']);
      expect(credits.consume).not.toHaveBeenCalled();
    });

    it('lets a call through unchecked when the feature is gone, and still charges a unit', async () => {
      const { service, prisma, credits, order } = build({
        noConfig: true,
        row: server({ featureCode: 'forecasts' }),
      });
      prisma.meteredFeature.findUnique.mockResolvedValue(null);

      await service.handle('weather', caller, call(), '{}');

      expect(credits.getBalance).not.toHaveBeenCalled();
      expect(order).toEqual(['upstream', 'consume', 'log']);
      expect(credits.consume).toHaveBeenCalledWith(
        expect.objectContaining({ featureCode: 'forecasts', units: 1 }),
      );
      expect(credits.consume.mock.calls[0][0]).not.toHaveProperty('amount');
    });

    it('charges nothing-credits through the ledger on a server with no price', async () => {
      const { service, prisma, credits } = build({
        noConfig: true,
        row: server({ creditsPerCall: null }),
        credits: { consume: jest.fn().mockResolvedValue({ success: true, remainingBalance: 10 }) },
      });

      await service.handle('weather', caller, call(), '{}');

      expect(credits.getBalance).not.toHaveBeenCalled();
      expect(credits.consume).toHaveBeenCalledWith(expect.objectContaining({ amount: 0 }));
      expect(logged(prisma)[0]).toMatchObject({ outcome: 'ok', creditsCharged: 0 });
    });

    it('refuses a missing entitlement with no link when the operator sells nothing', async () => {
      const { service, prisma, checkout } = build({
        noConfig: true,
        row: server({ pricingMode: 'entitlement', requiredEntitlement: 'pro' }),
      });

      const res = await service.handle('weather', caller, call(), '{}');

      expect(JSON.parse(res.body)).toEqual({
        jsonrpc: '2.0',
        id: 7,
        result: {
          content: [
            {
              type: 'text',
              text: 'This server requires "pro", which this account does not currently hold.',
            },
          ],
          isError: true,
        },
      });
      expect(checkout.createSession).not.toHaveBeenCalled();
      expect(forward).not.toHaveBeenCalled();
      expect(logged(prisma)[0]).toMatchObject({
        outcome: 'denied',
        detail: 'missing entitlement pro',
      });
    });

    it('sends the operator’s headers over the client’s, and only well-formed ones', async () => {
      const { service } = build({
        noConfig: true,
        row: server({
          pricingMode: 'free',
          upstreamHeaders: {
            'X-Key': 'secret',
            'mcp-method': 'operator-wins',
            'Bad Name': 'dropped',
            'X-Number': 5,
          },
        }),
      });
      upstreamAnswers({ status: 200 });

      const res = await service.handle('weather', caller, call(), '{"raw":true}', {
        'mcp-method': 'tools/call',
        'mcp-protocol-version': MCP_VERSION,
      });

      expect(forward).toHaveBeenCalledWith({
        url: 'https://tools.example.com/mcp',
        addresses: ['93.184.216.34'],
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'mcp-method': 'operator-wins',
          'mcp-protocol-version': MCP_VERSION,
          'X-Key': 'secret',
        },
        body: '{"raw":true}',
        timeoutMs: 30_000,
        captureBody: { maxBytes: 1024 * 1024 },
      });
      // An answer with no type and no body is still an answer.
      expect(res).toEqual({ status: 200, contentType: 'application/json', body: '' });
    });

    it('forwards with no operator headers when none are stored', async () => {
      const { service } = build({
        noConfig: true,
        row: server({ pricingMode: 'free', upstreamHeaders: null }),
      });

      await service.handle('weather', caller, call(), '{}');

      expect(forward.mock.calls[0][0].headers).toEqual({
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      });
    });

    it('takes the x402 payment out of what the operator’s server is sent', async () => {
      const { service } = build({ noConfig: true, row: server({ pricingMode: 'free' }) });
      const payload = call({ [X402_PAYMENT]: { signed: 'authorization' }, trace: 't-1' });

      await service.handle('weather', caller, payload, JSON.stringify(payload));

      expect(JSON.parse(forward.mock.calls[0][0].body)).toEqual({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'forecast', _meta: { trace: 't-1' } },
      });
    });

    it('carries mcp-* headers lower-cased, lists joined, and none that hold a line break', () => {
      expect(
        mcpRequestHeaders({
          'MCP-Protocol-Version': MCP_VERSION,
          'Mcp-Name': ['a', 'b'],
          'mcp-session-id': 'one\r\ntwo',
          'mcp-absent': undefined,
          mcp_bad: 'x',
          authorization: 'Bearer t',
        }),
      ).toEqual({ 'mcp-protocol-version': MCP_VERSION, 'mcp-name': 'a, b' });
      expect(mcpRequestHeaders(undefined as any)).toEqual({});
    });
  });

  describe('a hold taken before the call, by a client that declared nothing', () => {
    const env = { MCP_RESERVE_BEFORE_CALL: 'true' };

    it('holds, calls, settles, logs: in that order, under a key of its own', async () => {
      const { service, prisma, credits, order } = build({ env });

      await service.handle('weather', caller, call(), '{}');

      expect(order).toEqual(['balance', 'consume', 'upstream', 'settle', 'log']);
      const held = credits.consume.mock.calls[0][0];
      expect(held).toEqual({
        userId: 'user-1',
        serviceId: 'svc-a',
        amount: 2,
        description: 'MCP call to Weather tools',
        metadata: { via: 'mcp-gateway', mcpServerId: 'srv-1', slug: 'weather' },
        idempotencyKey: expect.stringMatching(/^mcp-hold:[0-9a-f-]{36}$/),
        hold: true,
      });
      expect(credits.settleHold).toHaveBeenCalledWith({
        userId: 'user-1',
        idempotencyKey: held.idempotencyKey,
      });
      expect(logged(prisma)[0]).toMatchObject({ outcome: 'ok', creditsCharged: 2, detail: null });
    });

    it('holds one unit of a metered feature, and what the ledger says it took', async () => {
      const { service, prisma, credits } = build({
        env,
        row: server({ featureCode: 'forecasts' }),
        credits: {
          consume: jest.fn().mockResolvedValue({ success: true, remainingBalance: 7 }),
        },
      });

      await service.handle('weather', caller, call(), '{}');

      expect(credits.consume).toHaveBeenCalledWith(
        expect.objectContaining({ featureCode: 'forecasts', units: 1, hold: true }),
      );
      // The ledger named no amount, so the hold is taken to be the price: 2.5, rounded up.
      expect(logged(prisma)[0]).toMatchObject({ outcome: 'ok', creditsCharged: 3 });
    });

    it('refuses with the ledger’s reason, or "hold failed" when it gives none', async () => {
      const { service, prisma, order } = build({
        env,
        credits: { consume: jest.fn().mockResolvedValue({ success: false, remainingBalance: 9 }) },
      });

      const res = await service.handle('weather', caller, call(), '{}');

      expect(JSON.parse(res.body).result.content[0].text).toBe(
        'This call costs 2 credit(s) and the account cannot cover it now (hold failed).',
      );
      expect(order).toEqual(['balance', 'log']);
      expect(logged(prisma)[0]).toMatchObject({ outcome: 'denied', detail: 'hold failed' });
    });
  });

  describe('a prepaid call', () => {
    it('asks the ledger and the operator in one order: price, key, balance, call, charge, log', async () => {
      const { service, prisma, credits, order } = build({ env: PAID });

      const res = await service.handle('weather', caller, paidCall(), '{}');

      expect(order).toEqual(['look', 'balance', 'upstream', 'consume', 'log']);
      expect(credits.chargeByKey).toHaveBeenCalledWith('user-1', 'mcp:srv-1:key-1');
      expect(credits.getBalance).toHaveBeenCalledWith('user-1', 'svc-a');
      expect(credits.consume).toHaveBeenCalledWith({
        userId: 'user-1',
        serviceId: 'svc-a',
        amount: 2,
        description: 'MCP call to Weather tools',
        metadata: {
          via: 'mcp-gateway',
          mcpServerId: 'srv-1',
          slug: 'weather',
          callDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
        },
        idempotencyKey: 'mcp:srv-1:key-1',
      });
      expect(JSON.parse(res.body).result._meta[PAID_CALLS]).toEqual({
        charged: { amount: '2', unit: CREDIT_UNIT },
        chargeId: 'call-1',
        method: 'prepaid',
        replayed: false,
        termsId: expect.any(String),
        termsHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(logged(prisma)).toEqual([
        expect.objectContaining({ outcome: 'ok', creditsCharged: 2, detail: null }),
      ]);
    });

    it('marks a 2026-07-28 tool result complete before it states the charge', async () => {
      const { service } = build({ env: PAID });

      const res = await service.handle(
        'weather',
        caller,
        paidCall({ [PROTOCOL_VERSION]: MCP_VERSION }),
        '{}',
      );

      const result = JSON.parse(res.body).result;
      expect(result.resultType).toBe('complete');
      expect(result._meta[PAID_CALLS].charged).toEqual({ amount: '2', unit: CREDIT_UNIT });
    });

    it('relays an upstream failure as it came, uncharged', async () => {
      const { service, prisma, credits, order } = build({ env: PAID });
      upstreamAnswers({ status: 503, contentType: 'text/plain', body: 'busy' });

      const res = await service.handle('weather', caller, paidCall(), '{}');

      expect(res).toEqual({ status: 503, contentType: 'text/plain', body: 'busy' });
      expect(order).toEqual(['look', 'balance', 'log']);
      expect(credits.consume).not.toHaveBeenCalled();
      expect(logged(prisma)[0]).toMatchObject({
        outcome: 'upstream_error',
        detail: 'upstream 503',
        creditsCharged: 0,
      });
    });

    it('states the key’s lifetime as configured, and a day when that is under a minute', async () => {
      const init = {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { capabilities: { extensions: { [PAID_CALLS]: {} } } },
      };
      const stated = async (seconds: string) => {
        const { service } = build({ env: { ...PAID, MCP_KEY_LIFETIME_SECONDS: seconds } });
        upstreamAnswers({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { capabilities: {} } }),
        });
        const res = await service.handle('weather', caller, init, '{}');
        return JSON.parse(res.body).result.capabilities.extensions[PAID_CALLS];
      };

      expect(await stated('120')).toEqual({
        methods: ['prepaid'],
        units: [CREDIT_UNIT],
        keyLifetime: 120,
      });
      expect((await stated('59')).keyLifetime).toBe(86_400);
      expect((await stated('90.5')).keyLifetime).toBe(86_400);
    });

    describe('with the credits held first', () => {
      it('holds under the caller’s key with the call’s digest, then settles', async () => {
        const { service, credits, order } = build({ env: RESERVED });

        await service.handle('weather', caller, paidCall(), '{}');

        expect(order).toEqual(['look', 'consume', 'upstream', 'settle', 'log']);
        expect(credits.getBalance).not.toHaveBeenCalled();
        expect(credits.consume).toHaveBeenCalledWith(
          expect.objectContaining({
            idempotencyKey: 'mcp:srv-1:key-1',
            hold: true,
            amount: 2,
            metadata: expect.objectContaining({ callDigest: expect.any(String) }),
          }),
        );
        expect(credits.settleHold).toHaveBeenCalledWith({
          userId: 'user-1',
          idempotencyKey: 'mcp:srv-1:key-1',
        });
      });

      it('refuses a hold the balance cannot cover, with the balance and where to top up', async () => {
        const { service, prisma, order } = build({
          env: RESERVED,
          row: server({ priceCode: 'credits-100' }),
          credits: {
            consume: jest.fn().mockResolvedValue({
              success: false,
              error: 'Insufficient credits',
              remainingBalance: 1,
            }),
          },
        });

        const res = await service.handle('weather', caller, paidCall(), '{}');

        expect(JSON.parse(res.body).error).toEqual({
          code: -32402,
          message: 'Payment required',
          data: {
            reason: 'insufficient_funds',
            price: { amount: '2', unit: CREDIT_UNIT },
            basis: 'fixed',
            accepts: [
              {
                method: 'prepaid',
                balance: { amount: '1', unit: CREDIT_UNIT },
                topUpUrl: 'https://app/checkout/o1#t=tok',
              },
            ],
            terms: [expect.objectContaining({ method: 'prepaid' })],
          },
        });
        expect(forward).not.toHaveBeenCalled();
        expect(order).toEqual(['look', 'log']);
        expect(logged(prisma)[0]).toMatchObject({
          outcome: 'denied',
          detail: 'Insufficient credits',
        });
      });

      it('refuses a key charged between the look and the hold, before any work', async () => {
        const refused = async (earlier?: any) => {
          const { service, prisma, credits } = build({
            env: RESERVED,
            credits: {
              consume: jest.fn().mockResolvedValue({
                success: true,
                remainingBalance: 8,
                creditsCharged: 2,
                replayed: true,
                ...(earlier ? { earlier } : {}),
              }),
            },
          });
          const res = await service.handle('weather', caller, paidCall(), '{}');
          expect(forward).not.toHaveBeenCalled();
          expect(credits.releaseHold).not.toHaveBeenCalled();
          expect(credits.settleHold).not.toHaveBeenCalled();
          expect(logged(prisma)[0]).toMatchObject({
            outcome: 'denied',
            detail: 'key already charged',
          });
          return JSON.parse(res.body).error;
        };

        // What the ledger remembers of the earlier call decides what is said.
        expect((await refused()).data).toEqual({
          reason: 'key_used',
          detail: 'this operationKey already paid for another call; a new call needs a new key',
          sameCall: false,
        });
        const other = await refused({
          metadata: { callDigest: 'another' },
          createdAt: new Date('2026-01-02T03:04:05Z'),
          amount: 2,
        });
        expect(other.code).toBe(-32602);
        expect(other.data.sameCall).toBe(false);
      });

      it('answers, states nothing charged and logs unpaid when the hold was swept meanwhile', async () => {
        const { service, prisma, order } = build({
          env: RESERVED,
          credits: { settleHold: jest.fn().mockResolvedValue(false) },
        });

        const res = await service.handle('weather', caller, paidCall(), '{}');

        const result = JSON.parse(res.body).result;
        expect(result.content[0].text).toBe('sunny');
        expect(result._meta[PAID_CALLS].charged).toEqual({ amount: '0', unit: CREDIT_UNIT });
        expect(order).toEqual(['look', 'consume', 'upstream', 'log']);
        expect(logged(prisma)[0]).toMatchObject({
          outcome: 'unpaid',
          creditsCharged: 0,
          detail: 'hold released before the upstream answered',
        });
      });

      it('gives the hold back when the upstream fails, and relays the failure', async () => {
        const { service, prisma, credits, order } = build({ env: RESERVED });
        upstreamAnswers({ status: 500, contentType: 'application/json', body: '{}' });

        const res = await service.handle('weather', caller, paidCall(), '{}');

        expect(res.status).toBe(500);
        expect(order).toEqual(['look', 'consume', 'release', 'log']);
        expect(credits.releaseHold).toHaveBeenCalledWith({
          userId: 'user-1',
          idempotencyKey: 'mcp:srv-1:key-1',
        });
        expect(logged(prisma)[0]).toMatchObject({
          outcome: 'upstream_error',
          detail: 'upstream 500',
        });
      });
    });
  });

  describe('when x402 cannot be offered', () => {
    const down = () => x402Calls({ offer: jest.fn().mockRejectedValue(new Error('rpc is down')) });

    it('quotes and takes credits alone', async () => {
      const calls = down();
      const { service, credits } = build({ env: PAID, calls });

      const quoted = await service.handle('weather', caller, call(declares()), '{}');
      const data = JSON.parse(quoted.body).error.data;
      expect(data.reason).toBe('payment_required');
      expect(data.accepts).toEqual([{ method: 'prepaid' }]);
      expect(data.terms).toHaveLength(1);
      expect(calls.accepts).not.toHaveBeenCalled();

      const res = await service.handle('weather', caller, paidCall(), '{}');
      expect(JSON.parse(res.body).result._meta[PAID_CALLS].method).toBe('prepaid');
      expect(credits.consume).toHaveBeenCalledTimes(1);
    });

    it('refuses a call that pays by x402 as a method it does not take', async () => {
      const { service, prisma } = build({ env: PAID, calls: down() });

      const res = await service.handle(
        'weather',
        caller,
        call({ ...declares(['prepaid', 'x402']), ...pays('20000', 'key-1', { method: 'x402' }) }),
        '{}',
      );

      expect(JSON.parse(res.body).error.data.reason).toBe('unsupported_method');
      expect(forward).not.toHaveBeenCalled();
      expect(logged(prisma)[0]).toMatchObject({ outcome: 'denied', detail: 'method x402' });
    });

    it('lists a priced tool as unpayable to a wallet that pays by x402 alone, a free one as free', async () => {
      const { service } = build({
        env: PAID,
        calls: down(),
        row: server({ toolPrices: { free_tool: 0 } }),
      });
      upstreamAnswers({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { tools: [{ name: 'forecast' }, { name: 'free_tool' }, { title: 'nameless' }] },
        }),
      });

      const res = await service.handle(
        'weather',
        caller,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: { _meta: { ...declares(['x402']), [PROTOCOL_VERSION]: MCP_VERSION } },
        },
        '{}',
      );

      expect(JSON.parse(res.body).result.tools).toEqual([
        { name: 'forecast', _meta: { [PAID_CALLS]: { reason: 'unsupported_method' } } },
        {
          name: 'free_tool',
          _meta: {
            [PAID_CALLS]: {
              price: { amount: '0', unit: usdcUnit() },
              basis: 'fixed',
              chargesErrors: true,
            },
          },
        },
        { title: 'nameless', _meta: { [PAID_CALLS]: { reason: 'unsupported_method' } } },
      ]);
    });
  });

  describe('a call paid by x402', () => {
    const KEY = 'key-0123456789abcdef';
    const x402Call = (max = '20000') =>
      call({
        ...declares(['prepaid', 'x402']),
        [PAID_CALLS]: {
          max: { amount: max, unit: usdcUnit() },
          operationKey: KEY,
          method: 'x402',
        },
        [X402_PAYMENT]: { signed: 'authorization' },
      });
    const row = (overrides: any = {}) => ({
      nonce: '0xABCDEF',
      fingerprint: null,
      createdAt: new Date('2026-01-02T03:04:05Z'),
      settledRaw: null,
      valueRaw: '20000',
      ...overrides,
    });
    const claimed = (overrides: any = {}) => ({
      kind: 'claimed',
      paid: { scheme: 'exact', payment: {} },
      payer: '0xpayer',
      row: row(),
      ...overrides,
    });
    const send = (service: McpProxyService, payload: any = x402Call()) =>
      service.handle('weather', caller, payload, JSON.stringify(payload));

    it('claims, calls, settles and logs in that order, and never passes the payment on', async () => {
      const order: string[] = [];
      const calls = x402Calls({
        begin: jest.fn(async () => (order.push('begin'), claimed())),
        settle: jest.fn(
          async () => (order.push('settle'), { ok: true, transaction: '0xtx', confirmed: true }),
        ),
      });
      const built = build({ env: PAID, calls });
      forward.mockImplementation(async () => {
        order.push('upstream');
        return {
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ jsonrpc: '2.0', id: 7, result: { content: [] } }),
        };
      });

      const res = await send(built.service);

      expect(order).toEqual(['begin', 'upstream', 'settle']);
      expect(JSON.parse(forward.mock.calls[0][0].body).params._meta).not.toHaveProperty(
        X402_PAYMENT,
      );
      expect(calls.begin).toHaveBeenCalledWith({
        server: expect.objectContaining({ id: 'srv-1' }),
        userId: 'user-1',
        tool: 'forecast',
        args: undefined,
        key: KEY,
        max: '20000',
        raw: { signed: 'authorization' },
        offer: OFFER,
        amount: 20_000n,
        binds: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      });
      expect(calls.settle).toHaveBeenCalledWith(
        OFFER,
        { scheme: 'exact', payment: {} },
        expect.objectContaining({ nonce: '0xABCDEF' }),
        20_000n,
        undefined,
      );
      expect(built.credits.consume).not.toHaveBeenCalled();
      expect(logged(built.prisma)).toEqual([
        expect.objectContaining({
          outcome: 'ok',
          toolName: 'forecast',
          creditsCharged: 0,
          detail: 'x402 20000 of USDC on Base, 0xtx',
        }),
      ]);
      const statement = JSON.parse(res.body).result._meta[PAID_CALLS];
      expect(statement).toMatchObject({
        charged: { amount: '20000', unit: usdcUnit() },
        chargeId: 'call-1',
        method: 'x402',
        replayed: false,
        settlement: { transaction: '0xtx', network: 'eip155:8453', payer: '0xpayer' },
      });
      expect(statement).not.toHaveProperty('binding');
    });

    it('states unsigned terms and gives no receipt when no signing key can be made', async () => {
      const signerOf = jest.spyOn(signedTerms, 'signerOf').mockImplementation(() => {
        throw new Error('no seal');
      });
      try {
        const calls = x402Calls({
          begin: jest.fn().mockResolvedValue(claimed()),
          settle: jest.fn().mockResolvedValue({ ok: true, transaction: '', confirmed: false }),
        });
        const { service, prisma } = build({ env: PAID, calls });

        const quoted = await service.handle('weather', caller, call(declares()), '{}');
        const terms = JSON.parse(quoted.body).error.data.terms;
        expect(terms.map((t: any) => t.method)).toEqual(['prepaid', 'x402']);
        expect(terms[1]).not.toHaveProperty('offer');

        const res = await send(service);
        const meta = JSON.parse(res.body).result._meta;
        expect(meta[PAID_CALLS]).not.toHaveProperty('receipt');
        expect(meta[PAID_CALLS].settlement).toMatchObject({ status: 'confirming' });
        expect(meta['x402/payment-response']).not.toHaveProperty('extensions');
        expect(logged(prisma).at(-1)).toMatchObject({
          outcome: 'ok',
          detail: 'x402 20000 of USDC on Base, nothing to settle',
        });
      } finally {
        signerOf.mockRestore();
      }
    });

    it('gives the payment back unsent when the upstream fails', async () => {
      const claim = claimed();
      const calls = x402Calls({ begin: jest.fn().mockResolvedValue(claim) });
      const { service, prisma } = build({ env: PAID, calls });
      upstreamAnswers({ status: 502, contentType: 'application/json', body: '{"down":true}' });

      const res = await send(service);

      expect(res).toEqual({ status: 502, contentType: 'application/json', body: '{"down":true}' });
      expect(calls.release).toHaveBeenCalledWith(claim.row);
      expect(calls.settle).not.toHaveBeenCalled();
      expect(logged(prisma)[0]).toMatchObject({
        outcome: 'upstream_error',
        detail: 'upstream 502',
      });
    });

    it('withholds the answer when the settlement fails', async () => {
      const calls = x402Calls({
        begin: jest.fn().mockResolvedValue(claimed()),
        settle: jest.fn().mockResolvedValue({ ok: false, reason: 'reverted', transaction: '0xtx' }),
      });
      const { service, prisma } = build({ env: PAID, calls });

      const res = await send(service);

      const result = JSON.parse(res.body).result;
      expect(result.isError).toBe(true);
      expect(result.structuredContent.error).toBe('Settlement failed');
      expect(res.body).not.toContain('sunny');
      expect(calls.response).toHaveBeenCalledWith({
        success: false,
        payer: '0xpayer',
        amount: '20000',
        transaction: '0xtx',
        errorReason: 'reverted',
      });
      expect(logged(prisma)[0]).toMatchObject({
        outcome: 'unpaid',
        detail: 'x402 settlement failed: reverted',
      });
    });

    it('refuses a key that already paid, with what it paid, when no answer was kept', async () => {
      const calls = x402Calls({
        seen: jest.fn().mockResolvedValue(true),
        begin: jest.fn().mockResolvedValue({ kind: 'used', row: row() }),
      });
      const { service, prisma } = build({ env: PAID, calls });

      // A key the caller has used is not judged by today's ceiling.
      const res = await send(service, x402Call('1'));

      expect(JSON.parse(res.body).error.data).toEqual({
        reason: 'key_used',
        detail:
          'this operationKey already paid for this call; the answer is not kept, a new call needs a new key',
        sameCall: true,
        charged: { amount: '20000', unit: usdcUnit() },
        chargedAt: '2026-01-02T03:04:05.000Z',
      });
      expect(forward).not.toHaveBeenCalled();
      expect(logged(prisma)[0]).toMatchObject({ outcome: 'denied', detail: 'key already paid' });
    });

    it('answers what `begin` refuses: the terms again, or the request as invalid', async () => {
      const refused = async (begun: any) => {
        const calls = x402Calls({ begin: jest.fn().mockResolvedValue(begun) });
        const { service, prisma } = build({ env: PAID, calls });
        const res = await send(service);
        expect(forward).not.toHaveBeenCalled();
        return { body: JSON.parse(res.body), log: logged(prisma)[0], calls };
      };

      const again = await refused({ kind: 'required', error: 'Expired', reason: 'expired' });
      expect(again.body.result.structuredContent.error).toBe('Expired');
      expect(again.body.result.structuredContent.extensions).toMatchObject({
        own: true,
        [PAID_CALLS]: { info: { termsHash: expect.any(String) } },
      });
      expect(again.log).toMatchObject({ outcome: 'denied', detail: 'x402 expired' });

      const invalid = await refused({ kind: 'invalid', detail: 'the key is bound elsewhere' });
      expect(invalid.body.error).toMatchObject({
        code: -32602,
        data: { reason: 'invalid_payment', detail: 'the key is bound elsewhere' },
      });
      expect(invalid.log).toMatchObject({
        outcome: 'denied',
        detail: 'invalid payment: the key is bound elsewhere',
      });
    });
  });
});
