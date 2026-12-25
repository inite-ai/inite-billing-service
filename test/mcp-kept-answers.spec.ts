jest.mock('../src/workers/ssrf-guard', () => ({
  assertPublicUrl: jest.fn().mockResolvedValue({ ok: true, addresses: ['93.184.216.34'] }),
}));
jest.mock('../src/workers/pinned-post', () => ({
  postToPinnedAddress: jest.fn(),
}));

import { McpProxyService } from '../src/mcp/mcp-proxy.service';
import { KEPT_ANSWER_MAX_BYTES, KeptAnswers } from '../src/mcp/kept-answers';
import { PAID_CALLS, CREDIT_UNIT } from '../src/mcp/paid-calls';
import { postToPinnedAddress } from '../src/workers/pinned-post';
import { keptAnswerRows } from './support/kept-answers';

const forward = postToPinnedAddress as jest.Mock;

/**
 * A key pays for one call, once, and a repeat under it runs nothing. That left
 * a caller who lost the first answer paid up and empty-handed: the gateway
 * told it the key was used and that the answer was not kept. An agent in that
 * place signs a new payment for the same thing. So the answer is kept, sealed,
 * for the key's lifetime and given again to the same caller for the same call.
 */
describe('MCP gateway: the answer of a paid call is kept', () => {
  const server = {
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
  };

  /** The gateway with a ledger that remembers what each key was charged. */
  const build = (env: Record<string, string> = { MCP_KEEP_ANSWERS_ENABLED: 'true' }) => {
    const kept = keptAnswerRows();
    const charges = new Map<string, any>();
    const prisma: any = {
      mcpServer: { findFirst: jest.fn().mockResolvedValue(server) },
      mcpCall: { create: jest.fn().mockResolvedValue({ id: 'call-1' }) },
      mcpKeptAnswer: kept,
    };
    const credits = {
      getBalance: jest.fn().mockResolvedValue({ balance: 10 }),
      chargeByKey: jest.fn(
        async (user: string, key: string) => charges.get(`${user}|${key}`) ?? null,
      ),
      consume: jest.fn(async (input: any) => {
        charges.set(`${input.userId}|${input.idempotencyKey}`, {
          metadata: input.metadata,
          amount: input.amount,
          createdAt: new Date(),
        });
        return { success: true, remainingBalance: 8 };
      }),
    };
    const config = { get: (k: string) => (k === 'MCP_PAID_CALLS_ENABLED' ? 'true' : env[k]) };
    const service = new McpProxyService(
      prisma,
      credits as any,
      { getUserEntitlementsByUserId: jest.fn().mockResolvedValue([]) } as any,
      { createSession: jest.fn() } as any,
      config as any,
    );
    return { service, prisma, credits, kept };
  };

  const caller = { userId: 'user-1', isService: false, roles: [] };
  const call = (id: unknown = 7, name = 'forecast', key = 'key-1') => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: {
      name,
      _meta: {
        'io.modelcontextprotocol/clientCapabilities': {
          extensions: { [PAID_CALLS]: { methods: ['prepaid'] } },
        },
        [PAID_CALLS]: { max: { amount: '5', unit: CREDIT_UNIT }, operationKey: key },
      },
    },
  });
  const outcomes = (prisma: any) => prisma.mcpCall.create.mock.calls.map((c: any) => c[0].data);

  beforeEach(() => {
    forward.mockReset();
    forward.mockResolvedValue({
      status: 200,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        result: { content: [{ type: 'text', text: 'sunny' }] },
      }),
      contentType: 'application/json',
    });
  });

  it('gives the same answer again under the key, without running the tool or charging', async () => {
    const { service, credits, prisma } = build();
    const first = JSON.parse((await service.handle('weather', caller, call(), '{}')).body);
    forward.mockClear();

    const res = await service.handle('weather', caller, call(41), '{}');
    const again = JSON.parse(res.body);

    expect(forward).not.toHaveBeenCalled();
    expect(credits.consume).toHaveBeenCalledTimes(1);
    // The id of the request that asks now; the answer and the charge of the first.
    expect(again.id).toBe(41);
    expect(again.result.content).toEqual(first.result.content);
    expect(again.result._meta[PAID_CALLS]).toEqual({
      ...first.result._meta[PAID_CALLS],
      replayed: true,
    });
    expect(first.result._meta[PAID_CALLS].replayed).toBe(false);
    expect(outcomes(prisma).at(-1)).toMatchObject({ outcome: 'replayed', creditsCharged: 0 });
  });

  /**
   * The price can change between the call and the repeat. What was bought is
   * judged by what it was bought under: the repeat names the old terms, and
   * the price may now be over its ceiling, and it still gets its answer.
   */
  it('gives it again after the price changed, to a repeat that names the terms it paid under', async () => {
    const { service, credits, prisma } = build();
    const unpaid = call();
    delete (unpaid.params._meta as any)[PAID_CALLS];
    const refusal = JSON.parse((await service.handle('weather', caller, unpaid, '{}')).body);
    const termsHash = refusal.error.data.terms[0].termsHash;
    const paying = () => {
      const body = call();
      (body.params._meta as any)[PAID_CALLS].termsHash = termsHash;
      return body;
    };
    const first = JSON.parse((await service.handle('weather', caller, paying(), '{}')).body);
    expect(first.result._meta[PAID_CALLS].termsHash).toBe(termsHash);
    forward.mockClear();

    for (const creditsPerCall of [3, 9]) {
      prisma.mcpServer.findFirst.mockResolvedValue({ ...server, creditsPerCall });
      const again = JSON.parse((await service.handle('weather', caller, paying(), '{}')).body);
      expect(again.result.content).toEqual(first.result.content);
      expect(again.result._meta[PAID_CALLS]).toMatchObject({ replayed: true, termsHash });
    }
    expect(forward).not.toHaveBeenCalled();
    expect(credits.consume).toHaveBeenCalledTimes(1);

    // A call that has not been paid is still held to the terms in force.
    const fresh = paying();
    (fresh.params._meta as any)[PAID_CALLS].operationKey = 'key-2';
    const refused = JSON.parse((await service.handle('weather', caller, fresh, '{}')).body);
    expect(refused.error.data.reason).toBe('over_max');
  });

  it('gives it again as often as asked: one charge, one run', async () => {
    const { service, credits } = build();
    await service.handle('weather', caller, call(), '{}');
    for (const id of [8, 9, 10]) {
      const again = JSON.parse((await service.handle('weather', caller, call(id), '{}')).body);
      expect(again.result._meta[PAID_CALLS].replayed).toBe(true);
    }
    expect(forward).toHaveBeenCalledTimes(1);
    expect(credits.consume).toHaveBeenCalledTimes(1);
  });

  it('does not give it for another call under the key, or to another caller', async () => {
    const { service } = build();
    await service.handle('weather', caller, call(), '{}');
    forward.mockClear();

    const other = JSON.parse(
      (await service.handle('weather', caller, call(8, 'dear-tool'), '{}')).body,
    );
    expect(other.error.data).toMatchObject({ reason: 'key_used', sameCall: false });

    // Another caller's key-1 is another key: their call runs and is charged to them.
    const stranger = { ...caller, userId: 'user-2' };
    const theirs = JSON.parse((await service.handle('weather', stranger, call(9), '{}')).body);
    expect(theirs.result._meta[PAID_CALLS].replayed).toBe(false);
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it('keeps it sealed: the stored row does not hold the answer in the clear', async () => {
    const { service, kept } = build();
    await service.handle('weather', caller, call(), '{}');
    expect(kept.rows).toHaveLength(1);
    expect(kept.rows[0].sealed).toMatch(/^sealed:t1:/);
    expect(kept.rows[0].sealed).not.toContain('sunny');
  });

  it('a row moved under another key or caller does not open there', async () => {
    const { service, kept } = build();
    await service.handle('weather', caller, call(), '{}');
    kept.rows[0].userId = 'user-2';
    const stranger = { ...caller, userId: 'user-2' };
    const store = new KeptAnswers({ mcpKeptAnswer: kept } as any);
    const found = await store.find(
      {
        serverId: 'srv-1',
        userId: stranger.userId,
        key: kept.rows[0].operationKey,
        digest: kept.rows[0].callDigest,
      },
      1,
    );
    expect(found).toEqual({ answer: null, exhausted: false });
  });

  it('forgets it when the key’s lifetime is over, and the sweep deletes it', async () => {
    const { service, kept } = build();
    await service.handle('weather', caller, call(), '{}');
    kept.rows[0].expiresAt = new Date(Date.now() - 1000);
    forward.mockClear();

    const late = JSON.parse((await service.handle('weather', caller, call(8), '{}')).body);

    expect(late.error.data).toMatchObject({ reason: 'key_used', sameCall: true });
    expect(forward).not.toHaveBeenCalled();
    expect(await new KeptAnswers({ mcpKeptAnswer: kept } as any).sweep()).toBe(1);
    expect(kept.rows).toHaveLength(0);
  });

  it('keeps the answer for the lifetime the gateway states', async () => {
    const { service, kept } = build({
      MCP_KEEP_ANSWERS_ENABLED: 'true',
      MCP_KEY_LIFETIME_SECONDS: '600',
    });
    const before = Date.now();
    await service.handle('weather', caller, call(), '{}');
    const left = kept.rows[0].expiresAt.getTime() - before;
    expect(left).toBeGreaterThan(590_000);
    expect(left).toBeLessThan(610_000);
  });

  it('does not keep an answer too large, or an unpaid one, or anything while switched off', async () => {
    const large = build();
    forward.mockResolvedValue({
      status: 200,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        result: { content: [{ type: 'text', text: 'x'.repeat(KEPT_ANSWER_MAX_BYTES) }] },
      }),
      contentType: 'application/json',
    });
    await large.service.handle('weather', caller, call(), '{}');
    expect(large.kept.rows).toHaveLength(0);

    const failing = build();
    forward.mockResolvedValue({
      status: 200,
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, error: { code: -32000, message: 'boom' } }),
      contentType: 'application/json',
    });
    await failing.service.handle('weather', caller, call(), '{}');
    expect(failing.kept.rows).toHaveLength(0);

    const off = build({});
    forward.mockResolvedValue({
      status: 200,
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, result: { content: [] } }),
      contentType: 'application/json',
    });
    await off.service.handle('weather', caller, call(), '{}');
    const repeat = JSON.parse((await off.service.handle('weather', caller, call(8), '{}')).body);
    expect(off.kept.rows).toHaveLength(0);
    expect(off.kept.findUnique).not.toHaveBeenCalled();
    expect(repeat.error.data.reason).toBe('key_used');
  });

  it('a table that fails costs the caller nothing: the call is answered, the repeat refused', async () => {
    const { service, kept } = build();
    kept.upsert.mockRejectedValue(new Error('table is gone'));
    kept.findUnique.mockRejectedValue(new Error('table is gone'));

    const first = JSON.parse((await service.handle('weather', caller, call(), '{}')).body);
    const repeat = JSON.parse((await service.handle('weather', caller, call(8), '{}')).body);

    expect(first.result.content[0].text).toBe('sunny');
    expect(repeat.error.data.reason).toBe('key_used');
  });

  it('gives an answer that came as an event stream again as one', async () => {
    const { service } = build();
    const message = {
      jsonrpc: '2.0',
      id: 7,
      result: { content: [{ type: 'text', text: 'sunny' }] },
    };
    forward.mockResolvedValue({
      status: 200,
      body: `event: message\ndata: ${JSON.stringify(message)}\n\n`,
      contentType: 'text/event-stream',
    });
    await service.handle('weather', caller, call(), '{}');

    const res = await service.handle('weather', caller, call(8), '{}');

    expect(res.contentType).toBe('text/event-stream');
    const data = JSON.parse(res.body.split('data: ')[1].split('\n')[0]);
    expect(data).toMatchObject({ id: 8, result: { _meta: { [PAID_CALLS]: { replayed: true } } } });
  });
});
