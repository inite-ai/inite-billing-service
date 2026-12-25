import { createHash } from 'node:crypto';
import {
  decodeFunctionData,
  getAddress,
  keccak256,
  parseTransaction,
  toHex,
  verifyTypedData,
  type Hex,
  type PublicClient,
} from 'viem';
import {
  EIP2612_GAS_SPONSORING,
  PERMIT2_ADDRESS,
  SponsoredPermit,
  UPTO_PROXY_ABI,
  UPTO_PROXY_ADDRESS,
  UptoPayment,
  permitTypedData,
  uptoTypedData,
} from '../src/adapters/crypto/x402/upto';
import {
  UPTO_SETTLE_SELECTOR,
  UPTO_SETTLE_WITH_PERMIT_SELECTOR,
  turnkeyUptoPolicy,
} from '../src/adapters/crypto/x402/policy';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { keptAnswerRows } from './support/kept-answers';
import { McpProxyService } from '../src/mcp/mcp-proxy.service';
import { McpX402Calls, callFingerprint, canonical, usdcUnit } from '../src/mcp/mcp-x402-calls';
import {
  CLIENT_CAPABILITIES,
  PROTOCOL_VERSION,
  MCP_VERSION,
  CREDIT_UNIT,
  PAID_CALLS,
  boundNonce,
  resultHash,
  hashable,
} from '../src/mcp/paid-calls';
import { didDocument, read, signerOf } from '../src/mcp/signed-terms';
import { derivedSeed } from '../src/common/key-seal';
import { Relayer } from '../src/adapters/crypto/x402/relayer';
import { Authorization, typedData, usdcAddress } from '../src/adapters/crypto/x402/protocol';
import { parseCryptoSettings } from '../src/adapters/crypto/crypto-config';
import { turnCalls } from './helpers/x402-claims-fake';

const forward = jest.fn();
jest.mock('../src/workers/ssrf-guard', () => ({
  assertPublicUrl: jest.fn().mockResolvedValue({ ok: true, addresses: ['203.0.113.10'] }),
}));
jest.mock('../src/workers/pinned-post', () => ({
  postToPinnedAddress: (...args: any[]) => forward(...args),
}));

/**
 * One tool call paid directly by x402, on the gateway. Only the chain and
 * Turnkey are faked; the payment is really signed and really checked.
 *
 * What must hold: the operator's server is not called for a payment that does
 * not pay this call; nothing reaches the chain for a call that failed; one
 * payment pays for one call; the money goes to the address for calls, never
 * to a wallet invoices are paid to.
 */
describe('MCP gateway: a tool call paid by x402', () => {
  const WALLET = getAddress('0x2222222222222222222222222222222222222222');
  const CALLS = getAddress('0x4444444444444444444444444444444444444444');
  const RELAYER = getAddress('0x3333333333333333333333333333333333333333');
  const payer = privateKeyToAccount(generatePrivateKey());
  const KEY = 'call_0123456789abcdef';

  const chain = {
    sent: [] as Hex[],
    used: new Set<string>(),
    balance: 10_000_000n,
    /** What the payer let Permit2 spend. */
    allowance: 10_000_000n,
    /** The payer's next EIP-2612 nonce in the token. */
    permitNonce: 0n,
    /** Why the chain would refuse the settlement, when it would. */
    refuses: null as string | null,
    /** What was simulated, as calldata. */
    simulated: [] as Hex[],
    /** Authorizations somebody else put on chain: "payer:nonce" to what the transaction did. */
    landed: new Map<string, { hash: Hex; to: string; value: bigint; status?: string }>(),
    /** An authorization that lands while the tool runs, once the send is refused. */
    lands: null as null | (() => void),
  };
  const topic = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;
  let receipt: 'success' | 'reverted' = 'success';
  const client = {
    verifyTypedData: (args: any) => verifyTypedData(args),
    readContract: async ({ functionName, args }: any) =>
      functionName === 'authorizationState'
        ? chain.used.has(`${args[0].toLowerCase()}:${args[1]}`)
        : functionName === 'nonceBitmap'
          ? 0n
          : functionName === 'allowance'
            ? chain.allowance
            : functionName === 'nonces'
              ? chain.permitNonce
              : chain.balance,
    call: async ({ data }: any) => {
      chain.simulated.push(data);
      if (chain.refuses)
        throw Object.assign(new Error(chain.refuses), { shortMessage: chain.refuses });
      return { data: '0x' };
    },
    getBlockNumber: async () => 9_000n,
    request: async ({ params }: any) => {
      const [, from, nonce] = params[0].topics;
      const hit = chain.landed.get(`0x${from.slice(26)}:${nonce}`);
      return hit ? [{ transactionHash: hit.hash }] : [];
    },
    getTransactionReceipt: async ({ hash }: any) => {
      const [key, hit] = [...chain.landed].find(([, v]) => v.hash === hash)!;
      return {
        status: hit.status ?? 'success',
        logs: [
          {
            address: usdcAddress(),
            topics: [
              '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
              topic(key.split(':')[0]),
              topic(hit.to),
            ],
            data: `0x${hit.value.toString(16).padStart(64, '0')}`,
          },
        ],
      };
    },
    estimateGas: async () => 80_000n,
    estimateFeesPerGas: async () => ({ maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1n }),
    getTransactionCount: async () => chain.sent.length,
    sendRawTransaction: async ({ serializedTransaction }: any) => {
      chain.sent.push(serializedTransaction);
      return keccak256(serializedTransaction);
    },
    waitForTransactionReceipt: async ({ hash }: any) => ({
      status: receipt,
      transactionHash: hash,
      gasUsed: 70_000n,
      effectiveGasPrice: 10_000_000n,
    }),
  } as unknown as PublicClient;
  const signer = { address: RELAYER, signTransaction: async (unsigned: Hex) => unsigned };

  const server = (overrides: any = {}) => ({
    id: '11111111-1111-4111-8111-111111111111',
    serviceId: 'svc-a',
    slug: 'weather',
    name: 'Weather tools',
    upstreamUrl: 'https://tools.example.com/mcp',
    upstreamHeaders: {},
    isActive: true,
    pricingMode: 'per_call',
    creditsPerCall: 2,
    toolPrices: null,
    x402CreditPrice: '10000',
    featureCode: null,
    requiredEntitlement: null,
    priceCode: null,
    ...overrides,
  });

  /** The claims table, with both of its unique indexes. */
  const payments = () => {
    const rows: any[] = [];
    const clash = (d: any) =>
      rows.some(
        (r) =>
          (r.payer === d.payer && r.nonce === d.nonce) ||
          (d.mcpServerId && r.mcpServerId === d.mcpServerId && r.callKey === d.callKey),
      );
    return {
      rows,
      ...turnCalls(rows),
      create: async ({ data }: any) => {
        if (clash(data)) throw Object.assign(new Error('unique'), { code: 'P2002' });
        const row = {
          id: `claim-${rows.length + 1}`,
          status: 'claimed',
          txHash: null,
          createdAt: new Date(),
          ...data,
        };
        rows.push(row);
        return row;
      },
      findUnique: async ({ where }: any) =>
        rows.find((r) =>
          where.payer_nonce
            ? r.payer === where.payer_nonce.payer && r.nonce === where.payer_nonce.nonce
            : r.mcpServerId === where.mcpServerId_callKey.mcpServerId &&
              r.callKey === where.mcpServerId_callKey.callKey,
        ) ?? null,
      findMany: async () => rows,
      update: async ({ where, data }: any) =>
        Object.assign(
          rows.find((r) => r.id === where.id),
          data,
        ),
      upsert: async ({ where, update, create }: any) => {
        const row = rows.find((r) => r.id === where.id);
        if (row) return Object.assign(row, update);
        rows.push({ createdAt: new Date(), ...create });
        return rows.at(-1);
      },
      delete: async ({ where }: any) =>
        rows.splice(
          rows.findIndex((r) => r.id === where.id),
          1,
        ),
      deleteMany: async ({ where }: any) => {
        const i = rows.findIndex((r) => r.id === where.id && r.status === where.status);
        if (i >= 0) rows.splice(i, 1);
      },
    };
  };

  const build = (
    opts: {
      row?: any;
      on?: boolean;
      upto?: boolean;
      keep?: boolean;
      callsAddress?: string | null;
    } = {},
  ) => {
    const x402Payment = payments();
    const prisma: any = {
      mcpServer: { findFirst: jest.fn().mockResolvedValue(opts.row ?? server()) },
      mcpCall: { create: jest.fn().mockResolvedValue({ id: 'call-1' }) },
      meteredFeature: { findUnique: jest.fn().mockResolvedValue({ creditsPerUnit: '3' }) },
      paymentProvider: {
        findUnique: jest.fn().mockResolvedValue({
          isActive: true,
          config: {
            wallets: { BASE: WALLET },
            x402: {
              organizationId: 'org',
              relayerAddress: RELAYER,
              ...(opts.callsAddress === null ? {} : { callsAddress: opts.callsAddress ?? CALLS }),
            },
          },
        }),
      },
      x402Payment,
      mcpKeptAnswer: keptAnswerRows(),
      $executeRaw: jest.fn(),
    };
    prisma.$transaction = async (fn: any) => fn(prisma);
    const config: any = {
      get: (k: string) =>
        k === 'MCP_PAID_CALLS_ENABLED'
          ? 'true'
          : k === 'MCP_X402_CALLS_ENABLED'
            ? String(opts.on ?? true)
            : k === 'MCP_KEEP_ANSWERS_ENABLED'
              ? String(opts.keep ?? false)
              : k === 'MCP_X402_UPTO_ENABLED'
                ? String(opts.upto ?? false)
                : k === 'FRONTEND_URL'
                  ? 'https://billing.test'
                  : undefined,
    };
    const calls = new McpX402Calls(prisma, config);
    (calls as any).settlements.relayer = async () => new Relayer(signer as any, client);
    const credits = {
      getBalance: jest.fn(async () => ({ balance: 0 })),
      chargeByKey: jest.fn(async () => null),
      consume: jest.fn(),
    };
    const service = new McpProxyService(
      prisma,
      credits as any,
      { getUserEntitlementsByUserId: jest.fn().mockResolvedValue([]) } as any,
      { createSession: jest.fn().mockResolvedValue(null) } as any,
      config,
      undefined,
      calls,
    );
    return { service, prisma, credits, rows: x402Payment.rows };
  };

  const caller = { userId: 'user-1', isService: false, roles: [] };
  const declares = {
    'io.modelcontextprotocol/clientCapabilities': {
      extensions: { [PAID_CALLS]: { methods: ['x402', 'prepaid'] } },
    },
  };

  const sign = async (overrides: Partial<Authorization> = {}) => {
    const now = BigInt(Math.floor(Date.now() / 1000));
    const authorization: Authorization = {
      from: payer.address,
      to: CALLS,
      value: 20_000n,
      validAfter: now - 60n,
      validBefore: now + 110n,
      nonce: toHex(crypto.getRandomValues(new Uint8Array(32))),
      ...overrides,
    };
    const signature = await payer.signTypedData(typedData(authorization));
    const a = authorization;
    return {
      x402Version: 2,
      accepted: { scheme: 'exact', network: 'eip155:8453', asset: usdcAddress(), payTo: CALLS },
      payload: {
        signature,
        authorization: {
          from: a.from,
          to: a.to,
          value: a.value.toString(),
          validAfter: a.validAfter.toString(),
          validBefore: a.validBefore.toString(),
          nonce: a.nonce,
        },
      },
      extensions: { 'payment-identifier': { info: { required: true, id: KEY } } },
    };
  };

  const call = (
    opts: { payment?: any; max?: string; key?: string; args?: any; method?: string } = {},
  ) => ({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: {
      name: 'forecast',
      arguments: opts.args ?? { city: 'Lisbon' },
      _meta: {
        ...declares,
        [PAID_CALLS]: {
          max: { amount: opts.max ?? '20000', unit: usdcUnit() },
          operationKey: opts.key ?? KEY,
          method: opts.method ?? 'x402',
        },
        ...(opts.payment ? { 'x402/payment': opts.payment } : {}),
      },
    },
  });

  const ok = () => ({
    status: 200,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      result: { content: [{ type: 'text', text: 'sunny' }] },
    }),
    contentType: 'application/json',
  });
  const parse = (r: { body: string }) => JSON.parse(r.body);
  const outcomes = (prisma: any) => prisma.mcpCall.create.mock.calls.map((c: any) => c[0].data);

  beforeEach(() => {
    forward.mockReset();
    forward.mockImplementation(async () => ok());
    chain.sent.length = 0;
    chain.used.clear();
    chain.balance = 10_000_000n;
    chain.allowance = 10_000_000n;
    chain.permitNonce = 0n;
    chain.refuses = null;
    chain.simulated.length = 0;
    chain.landed.clear();
    chain.lands = null;
    receipt = 'success';
  });

  it('says it takes x402 and names its terms in a refusal', async () => {
    const { service } = build();
    forward.mockResolvedValueOnce({
      status: 200,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { capabilities: {} } }),
      contentType: 'application/json',
    });
    const init = await service.handle(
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
    expect(parse(init).result.capabilities.extensions[PAID_CALLS]).toEqual({
      units: [CREDIT_UNIT, usdcUnit()],
      methods: ['prepaid', 'x402'],
      keyLifetime: 86400,
      bindings: ['nonce'],
    });

    const bare = { ...call(), params: { name: 'forecast', _meta: declares } };
    const refused = parse(await service.handle('weather', caller, bare, '{}'));
    expect(refused.error.code).toBe(-32402);
    expect(refused.error.data.accepts[1]).toMatchObject({
      method: 'x402',
      scheme: 'exact',
      network: 'eip155:8453',
      amount: '20000',
      payTo: CALLS,
    });
    expect(forward).toHaveBeenCalledTimes(1);
  });

  describe('an agent that can pay only by x402', () => {
    const meta = {
      [PROTOCOL_VERSION]: MCP_VERSION,
      [CLIENT_CAPABILITIES]: { extensions: { [PAID_CALLS]: { methods: ['x402'] } } },
    };
    const request = (method: string, params = {}) => ({
      jsonrpc: '2.0',
      id: 3,
      method,
      params: { _meta: meta, ...params },
    });
    const read = async (service: McpProxyService, method: string, result: object) => {
      forward.mockResolvedValueOnce({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, result }),
      });
      return parse(await service.handle('weather', caller, request(method), '{}')).result;
    };

    it('quotes the same atomic USDC price in the catalogue, challenge and offer', async () => {
      const { service, credits } = build({ row: server({ toolPrices: { forecast: 3, ping: 0 } }) });
      const discovery = await read(service, 'server/discover', { capabilities: {} });
      expect(discovery.capabilities.extensions[PAID_CALLS]).toMatchObject({
        units: [usdcUnit()],
        methods: ['x402'],
        bindings: ['nonce'],
      });
      const list = await read(service, 'tools/list', {
        tools: [{ name: 'forecast' }, { name: 'other' }, { name: 'ping' }],
      });
      const prices = list.tools.map((t: any) => t._meta[PAID_CALLS].price);
      expect(prices).toEqual(
        ['30000', '20000', '0'].map((amount) => ({ amount, unit: usdcUnit() })),
      );
      const bare = request('tools/call', { name: 'forecast' });
      const { result } = parse(await service.handle('weather', caller, bare, '{}'));
      expect(result.isError).toBe(true);
      const challenge = result._meta[PAID_CALLS];
      expect(challenge.price).toEqual(prices[0]);
      expect(challenge.accepts).toEqual([
        { method: 'x402', ...result.structuredContent.accepts[0] },
      ]);
      expect(challenge.terms).toMatchObject([
        {
          method: 'x402',
          terms: {
            amount: '30000',
            currency: usdcUnit(),
            payee: CALLS,
          },
        },
      ]);
      expect(result.structuredContent.accepts[0].amount).toBe('30000');
      expect(JSON.stringify([discovery, list, result])).not.toMatch(/prepaid|ai\.inite\/credit/);
      expect(credits.getBalance).not.toHaveBeenCalled();
      expect(forward).toHaveBeenCalledTimes(2);
    });

    it('quotes a usage ceiling with integer precision beyond Number.MAX_SAFE_INTEGER', async () => {
      const { service } = build({
        upto: true,
        row: server({ usagePriced: true, x402CreditPrice: '9007199254740993' }),
      });
      const list = await read(service, 'tools/list', { tools: [{ name: 'forecast' }] });
      expect(list.tools[0]._meta[PAID_CALLS]).toMatchObject({
        basis: 'max',
        price: { amount: '18014398509481986', unit: usdcUnit() },
      });
    });

    it('reports an unavailable method without offering a balance or running the tool', async () => {
      const { service, credits } = build({ on: false });
      const discovery = await read(service, 'server/discover', { capabilities: {} });
      expect(discovery.capabilities.extensions[PAID_CALLS]).toMatchObject({
        methods: [],
        units: [],
      });
      const list = await read(service, 'tools/list', { tools: [{ name: 'forecast' }] });
      expect(list.tools[0]._meta[PAID_CALLS]).toEqual({ reason: 'unsupported_method' });
      const { result } = parse(
        await service.handle('weather', caller, request('tools/call', { name: 'forecast' }), '{}'),
      );
      expect(result.isError).toBe(true);
      expect(result._meta[PAID_CALLS]).toEqual({ reason: 'unsupported_method', accepts: [] });
      expect(credits.consume).not.toHaveBeenCalled();
      expect(forward).toHaveBeenCalledTimes(2);
    });

    it('never treats a missing method as authority to spend prepaid funds', async () => {
      const { service, credits } = build();
      const body = request('tools/call', {
        name: 'forecast',
        _meta: {
          ...meta,
          [PAID_CALLS]: { max: { amount: '2', unit: CREDIT_UNIT }, operationKey: KEY },
        },
      });
      const { result } = parse(await service.handle('weather', caller, body, '{}'));
      expect(result._meta[PAID_CALLS].reason).toBe('unsupported_method');
      expect(JSON.stringify(result)).not.toMatch(/prepaid|ai\.inite\/credit/);
      expect(credits.chargeByKey).not.toHaveBeenCalled();
      expect(forward).not.toHaveBeenCalled();
    });
  });

  it('answers an unpaid call in x402 form, without calling the server', async () => {
    const { service } = build();
    const result = parse(await service.handle('weather', caller, call(), '{}')).result;

    expect(result.isError).toBe(true);
    expect(result.structuredContent.accepts[0]).toMatchObject({ amount: '20000', payTo: CALLS });
    expect(result.structuredContent.extensions['payment-identifier'].info.required).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    expect(forward).not.toHaveBeenCalled();
  });

  it('releases an authorization without settling an intermediate result', async () => {
    const { service } = build();
    const body = call({ payment: await sign() });
    Object.assign(body.params._meta, { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' });
    const pending = {
      ...ok(),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        result: { resultType: 'input_required', inputRequests: {} },
      }),
    };
    forward.mockResolvedValueOnce(pending);
    const reply = await service.handle('weather', caller, body, JSON.stringify(body));
    expect(reply.body).toEqual(pending.body);
    expect(chain.sent).toHaveLength(0);
  });

  it('runs the call, then settles the payment to the address for calls', async () => {
    const { service, prisma, rows, credits } = build();
    const result = parse(
      await service.handle('weather', caller, call({ payment: await sign() }), '{}'),
    ).result;

    expect(result.content[0].text).toBe('sunny');
    expect(chain.sent).toHaveLength(1);
    expect(chain.sent[0].toLowerCase()).toContain(CALLS.slice(2).toLowerCase());
    expect(chain.sent[0].toLowerCase()).not.toContain(WALLET.slice(2).toLowerCase());
    expect(result._meta['x402/payment-response']).toMatchObject({
      success: true,
      network: 'eip155:8453',
      payer: payer.address,
      amount: '20000',
    });
    expect(result._meta[PAID_CALLS]).toMatchObject({
      charged: { amount: '20000', unit: usdcUnit() },
      method: 'x402',
      replayed: false,
      chargeId: 'call-1',
      settlement: { transaction: keccak256(chain.sent[0]), payer: payer.address },
    });
    expect(result._meta[PAID_CALLS].settlement.status).toBeUndefined();
    expect(rows[0]).toMatchObject({ status: 'mined', mcpServerId: server().id });
    expect(rows[0].callKey).toBe(`user-1:${KEY}`);
    expect(outcomes(prisma).at(-1).outcome).toBe('ok');
    // The credit ledger is not part of it.
    expect(credits.consume).not.toHaveBeenCalled();
  });

  it('does not call the server for a payment that does not pay this call', async () => {
    const { service } = build();
    const wrong = [
      await sign({ value: 19_999n }),
      await sign({ to: WALLET }),
      await sign({ validBefore: BigInt(Math.floor(Date.now() / 1000)) + 5n }),
    ];
    for (const payment of wrong) {
      const result = parse(await service.handle('weather', caller, call({ payment }), '{}')).result;
      expect(result.isError).toBe(true);
      expect(result.structuredContent.error).not.toBe('Payment required');
    }
    const forged = await sign();
    forged.payload.authorization.value = '20000';
    forged.payload.signature = (await sign()).payload.signature;
    const result = parse(
      await service.handle('weather', caller, call({ payment: forged }), '{}'),
    ).result;
    expect(result.structuredContent.error).toMatch(/signature/);

    chain.balance = 1n;
    const poor = parse(
      await service.handle('weather', caller, call({ payment: await sign() }), '{}'),
    ).result;
    expect(poor.structuredContent.error).toMatch(/enough USDC/);

    expect(forward).not.toHaveBeenCalled();
    expect(chain.sent).toHaveLength(0);
  });

  it('refuses a price above the ceiling, a ceiling in another unit, a short key', async () => {
    const { service } = build();
    const payment = await sign();

    const over = parse(
      await service.handle('weather', caller, call({ payment, max: '19999' }), '{}'),
    );
    expect(over.error.data.reason).toBe('over_max');
    expect(over.error.data.price).toEqual({ amount: '20000', unit: usdcUnit() });

    const body = call({ payment });
    body.params._meta[PAID_CALLS].max.unit = CREDIT_UNIT;
    expect(parse(await service.handle('weather', caller, body, '{}')).error.data.reason).toBe(
      'unit_mismatch',
    );

    const short = parse(
      await service.handle('weather', caller, call({ payment, key: 'k1' }), '{}'),
    );
    expect(short.error.data.reason).toBe('invalid_payment');

    const fraction = parse(
      await service.handle('weather', caller, call({ payment, max: '20000.5' }), '{}'),
    );
    expect(fraction.error.data.reason).toBe('invalid_payment');

    expect(forward).not.toHaveBeenCalled();
  });

  it('sends nothing to the chain for a call the server failed', async () => {
    const { service, rows, prisma } = build();
    forward.mockResolvedValueOnce({
      status: 200,
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, error: { code: -32000, message: 'boom' } }),
      contentType: 'application/json',
    });
    const payment = await sign();
    const failed = parse(await service.handle('weather', caller, call({ payment }), '{}'));

    expect(failed.error.message).toBe('boom');
    expect(chain.sent).toHaveLength(0);
    expect(rows).toHaveLength(0);
    expect(outcomes(prisma).at(-1).outcome).toBe('upstream_error');

    // The same payment and key still pay for the call once it works.
    const again = parse(await service.handle('weather', caller, call({ payment }), '{}')).result;
    expect(again._meta[PAID_CALLS].replayed).toBe(false);
    expect(chain.sent).toHaveLength(1);
  });

  it('does not run a paid call again under its key, and says what the key paid', async () => {
    const { service } = build();
    const payment = await sign();
    await service.handle('weather', caller, call({ payment }), '{}');
    chain.used.add(`${payer.address.toLowerCase()}:${payment.payload.authorization.nonce}`);
    forward.mockClear();

    const repeat = parse(await service.handle('weather', caller, call({ payment }), '{}'));

    expect(forward).not.toHaveBeenCalled();
    expect(chain.sent).toHaveLength(1);
    expect(repeat.error.data).toMatchObject({
      reason: 'key_used',
      sameCall: true,
      charged: { amount: '20000', unit: usdcUnit() },
    });
  });

  it('does not call a payment that is still on its way to the chain paid', async () => {
    const { service, prisma } = build();
    const payment = await sign();
    await service.handle('weather', caller, call({ payment }), '{}');
    // The repeat arrives while the first call's settlement holds the relayer's turn.
    prisma.x402Payment.rows[0].status = 'sending';
    forward.mockClear();

    const repeat = parse(await service.handle('weather', caller, call({ payment }), '{}'));

    expect(forward).not.toHaveBeenCalled();
    expect(chain.sent).toHaveLength(1);
    expect(JSON.stringify(repeat.error)).toContain('still in progress');
    expect(repeat.error.data?.reason).not.toBe('key_used');
  });

  /**
   * The case measured on agents: paid, the answer lost, the seller says only
   * "used". With the answer kept, sending the same payment again returns what
   * it bought, and there is nothing to pay a second time for.
   */
  it('gives the kept answer again for the same payment and key, and settles nothing more', async () => {
    const { service, prisma } = build({ keep: true });
    const payment = await sign();
    const first = parse(await service.handle('weather', caller, call({ payment }), '{}')).result;
    chain.used.add(`${payer.address.toLowerCase()}:${payment.payload.authorization.nonce}`);
    forward.mockClear();

    const again = parse(await service.handle('weather', caller, call({ payment }), '{}')).result;

    expect(forward).not.toHaveBeenCalled();
    expect(chain.sent).toHaveLength(1);
    expect(again.content).toEqual(first.content);
    expect(again._meta[PAID_CALLS]).toEqual({ ...first._meta[PAID_CALLS], replayed: true });
    expect(again._meta['x402/payment-response']).toEqual(first._meta['x402/payment-response']);
    expect(outcomes(prisma).at(-1).outcome).toBe('replayed');
    expect(prisma.mcpKeptAnswer.rows[0].sealed).not.toContain(payment.payload.signature);
  });

  it('gives the kept answer again after the price changed: the payment is not held to the new price', async () => {
    const { service, prisma } = build({ keep: true });
    const payment = await sign();
    const first = parse(await service.handle('weather', caller, call({ payment }), '{}')).result;
    chain.used.add(`${payer.address.toLowerCase()}:${payment.payload.authorization.nonce}`);
    forward.mockClear();
    // 30000 now: over the caller's ceiling of 20000, and not what was signed.
    prisma.mcpServer.findFirst.mockResolvedValue(server({ creditsPerCall: 3 }));

    const again = parse(await service.handle('weather', caller, call({ payment }), '{}')).result;

    expect(forward).not.toHaveBeenCalled();
    expect(chain.sent).toHaveLength(1);
    expect(again.content).toEqual(first.content);
    expect(again._meta[PAID_CALLS]).toEqual({ ...first._meta[PAID_CALLS], replayed: true });

    // A new key at the new price is refused as before.
    const fresh = parse(
      await service.handle('weather', caller, call({ payment, key: 'another-key-0001' }), '{}'),
    );
    expect(fresh.error.data.reason).toBe('over_max');
  });

  /**
   * What a payer signs in x402 names an amount and a payee, not the tool or
   * its arguments. With the nonce derived from the terms and the key, the
   * signature covers them: a payment signed for one call cannot pay another.
   */
  describe('a payment bound to its terms by the nonce', () => {
    /** The terms in force for a call, as an unpaid call is told them. */
    const termsOf = async (service: any, args?: any) => {
      const unpaid = parse(await service.handle('weather', caller, call({ args }), '{}')).result;
      return unpaid.structuredContent.extensions[PAID_CALLS].info.termsHash as string;
    };
    const naming = (body: any, termsHash?: string, binding: string | undefined = 'nonce') => {
      Object.assign(body.params._meta[PAID_CALLS], {
        ...(termsHash ? { termsHash } : {}),
        ...(binding ? { binding } : {}),
      });
      return body;
    };

    it('is the SHA-256 of the JCS text of the key and the terms hash', () => {
      const hash = 'ab'.repeat(32);
      expect(boundNonce(hash, KEY)).toBe(
        `0x${createHash('sha256')
          .update(`{"operationKey":${JSON.stringify(KEY)},"termsHash":"${hash}"}`)
          .digest('hex')}`,
      );
      expect(boundNonce(hash, KEY)).not.toBe(boundNonce(hash, `${KEY}-2`));
    });

    it('is taken, and the statement says the payment was bound', async () => {
      const { service } = build();
      const termsHash = await termsOf(service);
      const payment = await sign({ nonce: boundNonce(termsHash, KEY) });

      const result = parse(
        await service.handle('weather', caller, naming(call({ payment }), termsHash), '{}'),
      ).result;

      expect(result._meta[PAID_CALLS]).toMatchObject({ termsHash, binding: 'nonce' });
      expect(chain.sent).toHaveLength(1);
    });

    it('is recognised without being asked for; a random nonce is not called bound', async () => {
      const { service } = build();
      const termsHash = await termsOf(service);
      const bound = await sign({ nonce: boundNonce(termsHash, KEY) });
      const first = parse(await service.handle('weather', caller, call({ payment: bound }), '{}'));
      expect(first.result._meta[PAID_CALLS].binding).toBe('nonce');

      const key = 'another-key-0001';
      const random = await sign();
      random.extensions['payment-identifier'].info.id = key;
      const second = parse(
        await service.handle('weather', caller, call({ payment: random, key }), '{}'),
      );
      expect(second.result._meta[PAID_CALLS].replayed).toBe(false);
      expect(second.result._meta[PAID_CALLS].binding).toBeUndefined();
    });

    it('refuses a payment said to be bound whose nonce is not: nothing runs, nothing is taken', async () => {
      const { service, rows } = build();
      const termsHash = await termsOf(service);
      const payment = await sign();

      const refused = parse(
        await service.handle('weather', caller, naming(call({ payment }), termsHash), '{}'),
      );

      expect(refused.error.data.reason).toBe('invalid_payment');
      expect(JSON.stringify(refused.error.data)).toMatch(/nonce/);
      expect(forward).not.toHaveBeenCalled();
      expect(rows).toHaveLength(0);
      expect(chain.sent).toHaveLength(0);
    });

    it('refuses a payment bound to one call when it is sent to pay for another', async () => {
      const { service, rows } = build();
      const lisbon = await termsOf(service, { city: 'Lisbon' });
      const porto = await termsOf(service, { city: 'Porto' });
      expect(porto).not.toBe(lisbon);
      // Signed for Lisbon; the same amount and payee, so x402 alone would take it for Porto.
      const payment = await sign({ nonce: boundNonce(lisbon, KEY) });

      const swapped = parse(
        await service.handle(
          'weather',
          caller,
          naming(call({ payment, args: { city: 'Porto' } }), porto),
          '{}',
        ),
      );

      expect(swapped.error.data.reason).toBe('invalid_payment');
      expect(forward).not.toHaveBeenCalled();
      expect(rows).toHaveLength(0);
    });

    it('refuses a binding that names no terms, or one it does not know', async () => {
      const { service } = build();
      const payment = await sign();
      const bare = parse(await service.handle('weather', caller, naming(call({ payment })), '{}'));
      expect(bare.error.data.reason).toBe('invalid_payment');
      const odd = parse(
        await service.handle(
          'weather',
          caller,
          naming(call({ payment }), await termsOf(service), 'memo'),
          '{}',
        ),
      );
      expect(odd.error.data.reason).toBe('invalid_payment');
      expect(forward).not.toHaveBeenCalled();
    });
  });

  describe('what the gateway signs: the offer and the receipt', () => {
    const RESOURCE = 'https://billing.test/mcp/s/weather';
    /** The key the server's DID document names, as a verifier would fetch it. */
    const published = () =>
      (didDocument(signerOf(server().id, RESOURCE)!) as any).verificationMethod[0];
    const unpaid = async (service: any, args?: any) =>
      parse(await service.handle('weather', caller, call({ args }), '{}')).result.structuredContent
        .extensions;

    it('signs the offer: the price, the payee and the terms, under the server’s own key', async () => {
      const { service } = build();
      const extensions = await unpaid(service);
      const [offer] = extensions['offer-receipt'].info.offers;
      const terms = extensions[PAID_CALLS].info;

      expect(offer).toMatchObject({ format: 'jws', acceptIndex: 0 });
      const kid = JSON.parse(
        Buffer.from(offer.signature.split('.')[0], 'base64url').toString(),
      ).kid;
      const key = published();
      expect(kid).toBe(key.id);
      expect(kid.split('#')[0]).toBe('did:web:billing.test:mcp:s:weather');

      const signed = read(offer.signature, key.publicKeyJwk)!;
      expect(signed.payload).toMatchObject({
        version: 1,
        scheme: 'exact',
        network: 'eip155:8453',
        payTo: CALLS,
        amount: '20000',
        termsId: terms.terms.termsId,
        termsHash: terms.termsHash,
      });
      expect(signed.payload.resourceUrl).toMatch(/\/mcp\/s\/weather$/);
    });

    it('signs the same offer again for the same call, and another for other arguments', async () => {
      const { service } = build();
      const one = (await unpaid(service))['offer-receipt'].info.offers[0].signature;
      const again = (await unpaid(service))['offer-receipt'].info.offers[0].signature;
      const other = (await unpaid(service, { city: 'Porto' }))['offer-receipt'].info.offers[0]
        .signature;
      expect(again).toBe(one);
      expect(other).not.toBe(one);
    });

    it('does not forward or charge an unsupported outcome lookup', async () => {
      const { service, credits } = build({ keep: false });
      const reply = parse(
        await service.handle(
          'weather',
          caller,
          { id: 3, method: 'io.github.kingyewchoo/get-outcome' },
          '{}',
        ),
      );
      expect(reply.error.code).toBe(-32601);
      expect(forward).not.toHaveBeenCalled();
      expect(credits.consume).not.toHaveBeenCalled();
      expect(chain.sent).toHaveLength(0);
    });

    it('reads one confirmed result for the original buyer without forwarding or paying again', async () => {
      const { service, credits, prisma } = build({ keep: true });
      const payment = await sign();
      const first = parse(await service.handle('weather', caller, call({ payment }), '{}')).result;
      const request = {
        jsonrpc: '2.0',
        id: 8,
        method: 'io.github.kingyewchoo/get-outcome',
        params: {
          operationKey: KEY,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {
              extensions: { 'io.github.kingyewchoo/call-outcome': {} },
            },
          },
        },
      };
      const query = async (who = caller, message: unknown = request) =>
        parse(await service.handle('weather', who, message, JSON.stringify(message)));
      const restored = await query();
      expect(restored.id).toBe(8);
      expect(restored.result).toMatchObject({
        outcome: 'occurred',
        answer: 'available',
        receipt: first._meta[PAID_CALLS].receipt.signature,
      });
      expect(resultHash(restored.result.savedResult)).toBe(resultHash(first));
      const observation = {
        source: 'retained-paid-calls',
        window: { kind: 'current-record', operationKey: KEY },
        checkedAt: expect.any(String),
        exhausted: true,
      };
      expect(restored.result.observation).toEqual(observation);
      expect(new Date(restored.result.observation.checkedAt).toISOString()).toBe(
        restored.result.observation.checkedAt,
      );
      expect(restored.result.savedResult).not.toHaveProperty('observation');
      const unknown = { resultType: 'complete', outcome: 'unknown', observation };
      expect((await query({ ...caller, userId: 'different' })).result).toEqual(unknown);
      expect(prisma.mcpKeptAnswer.findUnique).toHaveBeenCalledTimes(1);

      const incomplete = { ...unknown, observation: { ...observation, exhausted: false } };
      jest.spyOn(prisma.x402Payment, 'findUnique').mockRejectedValueOnce(new Error('offline'));
      expect((await query()).result).toEqual(incomplete);
      expect(prisma.mcpKeptAnswer.findUnique).toHaveBeenCalledTimes(1);
      prisma.mcpKeptAnswer.findUnique.mockRejectedValueOnce(new Error('offline'));
      expect((await query()).result).toEqual(incomplete);
      expect((await query()).result.receipt).toBe(restored.result.receipt);
      prisma.mcpKeptAnswer.rows[0].expiresAt = new Date(0);
      expect((await query()).result).toEqual(unknown);
      expect(
        (await query(caller, { ...request, params: { ...request.params, idempotencyKey: KEY } }))
          .error.code,
      ).toBe(-32602);
      expect(
        (
          await query(caller, {
            ...request,
            params: {
              ...request.params,
              _meta: { ...request.params._meta, 'x402/payment': payment },
            },
          })
        ).error.code,
      ).toBe(-32602);
      expect(forward).toHaveBeenCalledTimes(1);
      expect(chain.sent).toHaveLength(1);
      expect(credits.consume).not.toHaveBeenCalled();
    });

    it('signs the receipt: the payment’s nonce, the terms, the key and the answer given', async () => {
      const { service } = build();
      const extensions = await unpaid(service);
      const termsHash = extensions[PAID_CALLS].info.termsHash as string;
      const nonce = boundNonce(termsHash, KEY);
      const payment = await sign({ nonce });

      const result = parse(await service.handle('weather', caller, call({ payment }), '{}')).result;
      const statement = result._meta[PAID_CALLS];
      const jwk = published().publicKeyJwk;
      const receipt = read(statement.receipt.signature, jwk)!.payload;

      expect(receipt).toMatchObject({
        version: 2,
        network: 'eip155:8453',
        payer: payer.address,
        transaction: statement.settlement.transaction,
        termsHash,
        operationKey: KEY,
        nonce,
        bound: true,
        amount: '20000',
      });
      // Anyone holding the receipt can do the payer's sum again.
      expect(boundNonce(receipt.termsHash, receipt.operationKey)).toBe(receipt.nonce);
      // The answer, without what the gateway put on it.
      expect(receipt.resultHash).toBe(resultHash(result));
      const { _meta: _left, ...answer } = result;
      expect(receipt.resultHash).toBe(resultHash(answer));
      // And in x402's own place for a receipt.
      expect(
        result._meta['x402/payment-response'].extensions['offer-receipt'].info.receipt,
      ).toEqual(statement.receipt);
    });

    it('hashes a result with numbers as RFC 8785 writes them (the vector from FSIG issue 22)', () => {
      const result = JSON.parse(
        '{"content":[{"type":"text","text":"21 C, wind 4 m/s"}],"structuredContent":{"tempC":21.0,"windMs":4.0,"humidity":0.62}}',
      );
      expect(canonical(result)).toBe(
        '{"content":[{"text":"21 C, wind 4 m/s","type":"text"}],"structuredContent":{"humidity":0.62,"tempC":21,"windMs":4}}',
      );
      expect(resultHash(result)).toBe(
        '584a72e4f2bdf6286a57a41c4ecd88433542c429ebb03ba4d86cdc6cfdabe1f6',
      );
      // Numbers a serializer that only sorts keys gets wrong (RFC 8785, section 3.2.2.3).
      expect(canonical(JSON.parse('[1e-7, 1.2345678901234568e+20, -0.0, 1e21, 4.50]'))).toBe(
        '[1e-7,123456789012345680000,0,1e+21,4.5]',
      );
    });

    it('hashes a result the same with no _meta, an empty one, or only the gateway’s two members', () => {
      // The server signs what a verifier will compute: a tool that itself returns
      // `_meta: {}` must not get a hash of its own (FSIG issue 22).
      const answer = { content: [{ type: 'text', text: 'sunny' }] };
      const bare = resultHash(answer);
      expect(resultHash({ ...answer, _meta: {} })).toBe(bare);
      expect(
        resultHash({ ...answer, _meta: { 'x402/payment-response': {}, [PAID_CALLS]: {} } }),
      ).toBe(bare);
      // A member of the tool's own stays in the hash.
      expect(resultHash({ ...answer, _meta: { 'example.com/trace': 'abc' } })).not.toBe(bare);
    });

    it('tells text every parser reads alike from text that changes on the way in', () => {
      expect(
        hashable('{"a":[1,2.5,-0,1e21,1.2345678901234568e+20,true,null,"x\\"y"],"b":{},"c":[ ]}'),
      ).toBe(true);
      expect(hashable('[9007199254740991,-9007199254740991]')).toBe(true);
      expect(hashable('["\\ud83d\\ude00"]')).toBe(true);
      // Two answers that JSON.parse reads as one.
      expect(JSON.parse('{"n":12345678901234567890}')).toEqual(
        JSON.parse('{"n":12345678901234567891}'),
      );
      expect(hashable('{"n":12345678901234567890}')).toBe(false);
      expect(hashable('[9007199254740992]')).toBe(false);
      expect(hashable('{"a":1,"a":2}')).toBe(false);
      expect(hashable('[{"x":{"a":1,"\\u0061":2}}]')).toBe(false);
      expect(hashable('["\\ud800"]')).toBe(false);
      expect(hashable('{"a":1} x')).toBe(false);
      expect(hashable('{"a":')).toBe(false);
    });

    it('charges and delivers an answer no hash can name, and signs that it is unattested', async () => {
      const { service } = build();
      forward.mockResolvedValueOnce({
        status: 200,
        body: '{"jsonrpc":"2.0","id":7,"result":{"content":[{"type":"text","text":"big"}],"structuredContent":{"n":12345678901234567890}}}',
        contentType: 'application/json',
      });

      const result = parse(
        await service.handle('weather', caller, call({ payment: await sign() }), '{}'),
      ).result;

      // The tool ran and the buyer has its answer: the call is paid for.
      expect(result.content[0].text).toBe('big');
      expect(chain.sent).toHaveLength(1);
      const receipt = read(
        result._meta[PAID_CALLS].receipt.signature,
        published().publicKeyJwk,
      )!.payload;
      expect(receipt.resultHash).toBeUndefined();
      expect(receipt.unattested).toBe('result_not_hashable');
      expect(receipt).toMatchObject({ version: 2, operationKey: KEY, amount: '20000' });
    });

    it('does not verify under another server’s key, or after a byte of it changed', async () => {
      const { service } = build();
      const offer = (await unpaid(service))['offer-receipt'].info.offers[0].signature as string;
      const other = signerOf('00000000-0000-4000-8000-000000000000', 'https://x.test/mcp/s/other')!;
      expect(read(offer, other.jwk)).toBeNull();

      const mine = signerOf(server().id, RESOURCE)!;
      expect(read(offer, mine.jwk)).not.toBeNull();
      const [h, b, sig] = offer.split('.');
      const forged = Buffer.from(
        JSON.stringify({ ...JSON.parse(Buffer.from(b, 'base64url').toString()), amount: '1' }),
      ).toString('base64url');
      expect(read(`${h}.${forged}.${sig}`, mine.jwk)).toBeNull();
    });

    it('makes the key again from the seal secret: one for a server, another for the next', () => {
      const seed = derivedSeed('signing', 'row-1');
      expect(seed).toHaveLength(32);
      expect(derivedSeed('signing', 'row-1').equals(seed)).toBe(true);
      expect(derivedSeed('signing', 'row-2').equals(seed)).toBe(false);
      expect(derivedSeed('other', 'row-1').equals(seed)).toBe(false);
      expect(signerOf(server().id, RESOURCE)!.jwk).toEqual(signerOf(server().id, RESOURCE)!.jwk);
    });

    it('gives the same receipt again with the kept answer', async () => {
      const { service } = build({ keep: true });
      const payment = await sign();
      const first = parse(await service.handle('weather', caller, call({ payment }), '{}')).result;
      chain.used.add(`${payer.address.toLowerCase()}:${payment.payload.authorization.nonce}`);
      const again = parse(await service.handle('weather', caller, call({ payment }), '{}')).result;
      expect(again._meta[PAID_CALLS].replayed).toBe(true);
      expect(again._meta[PAID_CALLS].receipt).toEqual(first._meta[PAID_CALLS].receipt);
    });
  });

  it('does not give the kept answer to another payment under the key', async () => {
    const { service } = build({ keep: true });
    await service.handle('weather', caller, call({ payment: await sign() }), '{}');
    forward.mockClear();

    const other = parse(
      await service.handle('weather', caller, call({ payment: await sign() }), '{}'),
    );

    expect(forward).not.toHaveBeenCalled();
    expect(other.result).toBeUndefined();
    expect(chain.sent).toHaveLength(1);
  });

  it('never passes the signed payment on to the operator’s server', async () => {
    const { service } = build();
    const payment = await sign();
    const request = call({ payment });
    await service.handle('weather', caller, request, JSON.stringify(request));

    const body = forward.mock.calls[0][0].body as string;
    const sent = JSON.parse(body);
    expect(sent.params._meta['x402/payment']).toBeUndefined();
    expect(body).not.toContain(payment.payload.signature);
    // The rest of the request goes on as it came.
    expect(sent.params.name).toBe(request.params.name);
    expect(sent.params._meta[PAID_CALLS]).toBeDefined();
  });

  it('asks the chain before the work whether the payment would settle', async () => {
    const { service } = build();
    chain.refuses = 'Blacklistable: account is blacklisted';
    const refused = parse(
      await service.handle('weather', caller, call({ payment: await sign() }), '{}'),
    ).result;

    expect(refused.isError).toBe(true);
    expect(refused.structuredContent.error).toMatch(/blacklisted/);
    expect(forward).not.toHaveBeenCalled();
    expect(chain.sent).toHaveLength(0);
  });

  it('does not start a call it could not settle: fees too high', async () => {
    const { service } = build();
    const fees = (client as any).estimateFeesPerGas;
    (client as any).estimateFeesPerGas = async () => ({
      maxFeePerGas: 10_000_000_000n,
      maxPriorityFeePerGas: 1n,
    });
    try {
      const refused = parse(
        await service.handle('weather', caller, call({ payment: await sign() }), '{}'),
      ).result;
      expect(refused.structuredContent.error).toMatch(/fees/i);
      expect(forward).not.toHaveBeenCalled();
    } finally {
      (client as any).estimateFeesPerGas = fees;
    }
  });

  it('refuses a key that comes back with another call or another payment', async () => {
    const { service } = build();
    const payment = await sign();
    await service.handle('weather', caller, call({ payment }), '{}');
    forward.mockClear();

    const otherArgs = parse(
      await service.handle('weather', caller, call({ payment, args: { city: 'Porto' } }), '{}'),
    );
    expect(otherArgs.error.data).toMatchObject({ reason: 'invalid_payment' });
    expect(otherArgs.error.data.detail).toMatch(/another call/);

    const otherPayment = parse(
      await service.handle('weather', caller, call({ payment: await sign() }), '{}'),
    );
    expect(otherPayment.error.data.detail).toMatch(/another payment/);

    expect(forward).not.toHaveBeenCalled();
    expect(chain.sent).toHaveLength(1);
  });

  it('does not let one payment pay for two calls', async () => {
    const { service } = build();
    const payment = await sign();
    await service.handle('weather', caller, call({ payment }), '{}');
    chain.used.add(`${payer.address.toLowerCase()}:${payment.payload.authorization.nonce}`);
    forward.mockClear();

    const second = parse(
      await service.handle(
        'weather',
        caller,
        call({ payment, key: 'call_another_key_0001', args: { city: 'Porto' } }),
        '{}',
      ),
    );
    expect(second.error?.data.reason ?? second.result.structuredContent.error).toBeTruthy();
    expect(forward).not.toHaveBeenCalled();
    expect(chain.sent).toHaveLength(1);
  });

  it('lets one of two simultaneous calls with the same payment through', async () => {
    const { service } = build();
    const payment = await sign();
    forward.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return ok();
    });

    const answers = await Promise.all([
      service.handle('weather', caller, call({ payment }), '{}'),
      service.handle('weather', caller, call({ payment }), '{}'),
    ]);

    expect(forward).toHaveBeenCalledTimes(1);
    expect(chain.sent).toHaveLength(1);
    expect(
      answers.map(parse).filter((a) => a.error?.data.reason === 'invalid_payment'),
    ).toHaveLength(1);
  });

  it('withholds the answer when the settlement fails after the call', async () => {
    const { service, prisma } = build();
    receipt = 'reverted';
    const result = parse(
      await service.handle('weather', caller, call({ payment: await sign() }), '{}'),
    ).result;

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain('sunny');
    expect(result._meta['x402/payment-response']).toMatchObject({
      success: false,
      errorReason: 'settlement_reverted',
    });
    expect(outcomes(prisma).at(-1).outcome).toBe('unpaid');
  });

  /**
   * An `exact` authorization is settled by whoever broadcasts it, and it is
   * public once any transaction carried it (FSIG issue 22, case 10d). The
   * money then reached the payee without this gateway sending anything.
   */
  describe('a payment somebody else put on chain', () => {
    const OTHER = `0x${'ab'.repeat(32)}` as Hex;
    const termsOf = async (service: any) =>
      parse(await service.handle('weather', caller, call(), '{}')).result.structuredContent
        .extensions[PAID_CALLS].info.termsHash as string;
    /** Somebody else lands the payment: the nonce is spent and the transfer is on chain. */
    const land = (payment: any, did: { to?: string; value?: bigint; status?: string } = {}) => {
      const a = payment.payload.authorization;
      chain.used.add(`${a.from.toLowerCase()}:${a.nonce}`);
      chain.landed.set(`${a.from.toLowerCase()}:${a.nonce}`, {
        hash: OTHER,
        to: did.to ?? CALLS,
        value: did.value ?? 20_000n,
        ...(did.status ? { status: did.status } : {}),
      });
    };

    it('runs the call it paid for and names that transaction, sending nothing', async () => {
      const { service, rows } = build();
      const payment = await sign({ nonce: boundNonce(await termsOf(service), KEY) });
      land(payment);

      const result = parse(await service.handle('weather', caller, call({ payment }), '{}')).result;

      expect(result.content[0].text).toBe('sunny');
      expect(chain.sent).toHaveLength(0);
      expect(result._meta['x402/payment-response']).toMatchObject({
        success: true,
        transaction: OTHER,
      });
      expect(result._meta[PAID_CALLS].settlement.transaction).toBe(OTHER);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'mined', txHash: OTHER, settledRaw: '20000' });
      expect(forward).toHaveBeenCalledTimes(1);

      // And only once: the key is spent, and a repeat does not run the tool again.
      await service.handle('weather', caller, call({ payment }), '{}');
      expect(forward).toHaveBeenCalledTimes(1);
      expect(rows).toHaveLength(1);
    });

    it('honours it after its window has closed and with fees too high to send', async () => {
      const { service } = build();
      const now = BigInt(Math.floor(Date.now() / 1000));
      const payment = await sign({
        nonce: boundNonce(await termsOf(service), KEY),
        validBefore: now - 5n,
      });
      land(payment);
      (client as any).estimateFeesPerGas = async () => ({
        maxFeePerGas: 10n ** 18n,
        maxPriorityFeePerGas: 1n,
      });
      try {
        const result = parse(
          await service.handle('weather', caller, call({ payment }), '{}'),
        ).result;
        expect(result.content[0].text).toBe('sunny');
        expect(chain.sent).toHaveLength(0);
      } finally {
        (client as any).estimateFeesPerGas = async () => ({
          maxFeePerGas: 10_000_000n,
          maxPriorityFeePerGas: 1n,
        });
      }
    });

    it('keeps the call owed when the server fails: the same payment pays for the next try', async () => {
      const { service, rows } = build();
      const payment = await sign({ nonce: boundNonce(await termsOf(service), KEY) });
      land(payment);
      forward.mockResolvedValueOnce({
        status: 200,
        body: JSON.stringify({ jsonrpc: '2.0', id: 7, error: { code: -32000, message: 'boom' } }),
        contentType: 'application/json',
      });

      const failed = parse(await service.handle('weather', caller, call({ payment }), '{}'));
      expect(failed.error.message).toBe('boom');
      expect(rows).toHaveLength(0);

      const result = parse(await service.handle('weather', caller, call({ payment }), '{}')).result;
      expect(result.content[0].text).toBe('sunny');
      expect(chain.sent).toHaveLength(0);
    });

    it('does not take a payment read off the chain: one not bound to this call is refused', async () => {
      const { service } = build();
      // A random nonce: whoever saw the transaction knows everything this payment holds.
      const payment = await sign();
      land(payment);

      const refused = parse(
        await service.handle('weather', caller, call({ payment }), '{}'),
      ).result;

      expect(refused.isError).toBe(true);
      expect(refused.structuredContent.error).toMatch(/already used/);
      expect(forward).not.toHaveBeenCalled();
    });

    it('does not take another caller’s key for it: the nonce holds the key', async () => {
      const { service } = build();
      const payment = await sign({ nonce: boundNonce(await termsOf(service), KEY) });
      land(payment);
      const key = 'another-key-0001';
      payment.extensions['payment-identifier'].info.id = key;

      const refused = parse(
        await service.handle('weather', caller, call({ payment, key }), '{}'),
      ).result;

      expect(refused.isError).toBe(true);
      expect(forward).not.toHaveBeenCalled();
    });

    it('refuses a nonce that is spent with no transfer behind it: cancelled, or reverted', async () => {
      const { service } = build();
      const termsHash = await termsOf(service);
      const cancelled = await sign({ nonce: boundNonce(termsHash, KEY) });
      const a = cancelled.payload.authorization;
      chain.used.add(`${a.from.toLowerCase()}:${a.nonce}`);
      const first = parse(
        await service.handle('weather', caller, call({ payment: cancelled }), '{}'),
      ).result;
      expect(first.isError).toBe(true);
      expect(first.structuredContent.error).toMatch(/already used/);

      // A transaction that names the nonce and failed moved nothing.
      land(cancelled, { status: 'reverted' });
      const second = parse(
        await service.handle('weather', caller, call({ payment: cancelled }), '{}'),
      ).result;
      expect(second.isError).toBe(true);
      expect(forward).not.toHaveBeenCalled();
    });

    it('gives the answer when it landed while the tool ran and our own send reverted', async () => {
      const { service, rows } = build();
      const payment = await sign();
      forward.mockImplementationOnce(async () => {
        land(payment);
        return ok();
      });
      receipt = 'reverted';

      const result = parse(await service.handle('weather', caller, call({ payment }), '{}')).result;

      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toBe('sunny');
      expect(result._meta['x402/payment-response']).toMatchObject({
        success: true,
        transaction: OTHER,
      });
      expect(rows[0]).toMatchObject({ status: 'mined', txHash: OTHER });
    });

    it('still withholds the answer when our send reverted and nobody paid', async () => {
      const { service } = build();
      receipt = 'reverted';
      const result = parse(
        await service.handle('weather', caller, call({ payment: await sign() }), '{}'),
      ).result;
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('sunny');
    });
  });

  it('is not offered while switched off, without an address, or without a price', async () => {
    for (const opts of [
      { on: false },
      { callsAddress: null },
      // An address invoices are paid to is not an address for calls.
      { callsAddress: WALLET },
      { row: server({ x402CreditPrice: null }) },
      { row: server({ featureCode: 'chat' }) },
    ]) {
      const { service } = build(opts);
      const refused = parse(
        await service.handle('weather', caller, call({ payment: await sign() }), '{}'),
      );
      expect(refused.error?.data.reason ?? 'ran').toBe('unsupported_method');
      expect(refused.error.data.accepts).toHaveLength(1);
    }
    expect(forward).not.toHaveBeenCalled();
  });

  it('drops an address for calls that is a receiving wallet', () => {
    const parsed = (callsAddress: string) =>
      parseCryptoSettings({
        isActive: true,
        config: { wallets: { EVM: WALLET }, x402: { callsAddress } },
      })!.x402.callsAddress;
    expect(parsed(WALLET.toLowerCase())).toBeUndefined();
    expect(parsed(CALLS)).toBe(CALLS);
    expect(parsed('0x12')).toBeUndefined();
  });

  it('fingerprints a call the same way whatever the order of its keys', () => {
    expect(canonical({ b: 1, a: [true, null, 'x'], c: { z: 1, y: 2 } })).toBe(
      '{"a":[true,null,"x"],"b":1,"c":{"y":2,"z":1}}',
    );
    const base = {
      server: 'https://billing.test/mcp/s/weather',
      tool: 'forecast',
      payTo: CALLS,
      asset: usdcUnit(),
      max: '20000',
      operationKey: KEY,
    };
    const one = callFingerprint({ ...base, arguments: { a: 1, b: 2 } });
    expect(callFingerprint({ ...base, arguments: { b: 2, a: 1 } })).toBe(one);
    expect(callFingerprint({ ...base, arguments: { a: 1, b: 3 } })).not.toBe(one);
    expect(callFingerprint({ ...base, tool: 'other', arguments: { a: 1, b: 2 } })).not.toBe(one);
  });
  describe('a price that is a ceiling, paid with the upto scheme', () => {
    const metered = () => server({ usagePriced: true });
    const signUpto = async (overrides: Partial<UptoPayment> = {}) => {
      const now = BigInt(Math.floor(Date.now() / 1000));
      const p: UptoPayment = {
        network: 'eip155:8453',
        from: payer.address,
        token: usdcAddress(),
        max: 20_000n,
        spender: UPTO_PROXY_ADDRESS,
        nonce: BigInt(toHex(crypto.getRandomValues(new Uint8Array(32)))),
        deadline: now + 110n,
        to: CALLS,
        facilitator: RELAYER,
        validAfter: 0n,
        signature: '0x',
        ...overrides,
      };
      const signature = await payer.signTypedData(uptoTypedData(p) as any);
      return {
        x402Version: 2,
        accepted: { scheme: 'upto', network: p.network, asset: usdcAddress(), payTo: CALLS },
        payload: {
          signature,
          permit2Authorization: {
            permitted: { token: p.token, amount: p.max.toString() },
            from: p.from,
            spender: p.spender,
            nonce: toHex(p.nonce),
            deadline: p.deadline.toString(),
            witness: {
              to: p.to,
              facilitator: p.facilitator,
              validAfter: p.validAfter.toString(),
            },
          },
        },
      };
    };
    /** The operator's server says what the call used. */
    const used = (credits: string) =>
      forward.mockImplementation(async () => ({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          result: {
            content: [{ type: 'text', text: 'sunny' }],
            _meta: {
              [PAID_CALLS]: { usage: { amount: credits, unit: CREDIT_UNIT } },
            },
          },
        }),
      }));
    const settledFor = () => {
      const tx = parseTransaction(chain.sent[0] as any);
      const call = decodeFunctionData({ abi: UPTO_PROXY_ABI, data: tx.data! });
      return { to: getAddress(tx.to!), amount: call.args[1], recipient: (call.args[3] as any).to };
    };

    it('names the ceiling, the scheme and who may settle', async () => {
      const { service } = build({ row: metered(), upto: true });
      const result = parse(await service.handle('weather', caller, call(), '{}')).result;

      expect(result.structuredContent.accepts[0]).toMatchObject({
        scheme: 'upto',
        amount: '20000',
        payTo: CALLS,
        extra: { facilitatorAddress: RELAYER },
      });

      forward.mockResolvedValueOnce({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'forecast' }] } }),
      });
      const list = parse(
        await service.handle(
          'weather',
          caller,
          { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: declares } },
          '{}',
        ),
      ).result;
      expect(list.tools[0]._meta[PAID_CALLS]).toMatchObject({
        price: { amount: '2', unit: CREDIT_UNIT },
        basis: 'max',
      });
    });

    it('settles what the call used, not what was signed', async () => {
      const { service, rows } = build({ row: metered(), upto: true });
      used('1');
      const result = parse(
        await service.handle('weather', caller, call({ payment: await signUpto() }), '{}'),
      ).result;

      expect(result.content[0].text).toBe('sunny');
      expect(settledFor()).toEqual({ to: UPTO_PROXY_ADDRESS, amount: 10_000n, recipient: CALLS });
      expect(result._meta['x402/payment-response']).toMatchObject({
        success: true,
        amount: '10000',
        payer: payer.address,
      });
      expect(result._meta[PAID_CALLS]).toMatchObject({
        charged: { amount: '10000', unit: usdcUnit() },
        method: 'x402',
      });
      // The operator's note of the use does not reach the caller as if it were the statement.
      expect(result._meta[PAID_CALLS].usage).toBeUndefined();
      expect(rows[0]).toMatchObject({ valueRaw: '20000', settledRaw: '10000', status: 'mined' });
    });

    it('never settles more than the price, whatever the server says was used', async () => {
      for (const claim of ['3', '999999999', '-1', '1.5', 'lots']) {
        const { service } = build({ row: metered(), upto: true });
        chain.sent.length = 0;
        used(claim);
        await service.handle('weather', caller, call({ payment: await signUpto() }), '{}');
        expect(settledFor().amount).toBe(20_000n);
      }
    });

    it('sends nothing to the chain for a call that used nothing', async () => {
      const { service, rows } = build({ row: metered(), upto: true });
      used('0');
      const result = parse(
        await service.handle('weather', caller, call({ payment: await signUpto() }), '{}'),
      ).result;

      expect(chain.sent).toHaveLength(0);
      expect(result._meta[PAID_CALLS].charged).toEqual({ amount: '0', unit: usdcUnit() });
      expect(result._meta['x402/payment-response']).toMatchObject({
        success: true,
        transaction: '',
        amount: '0',
      });
      expect(rows[0]).toMatchObject({ status: 'zero', settledRaw: '0' });
    });

    it('does not call the server for an authorization that does not cover the terms', async () => {
      const { service } = build({ row: metered(), upto: true });
      const wrong = [
        await signUpto({ max: 19_999n }),
        // More than the terms say a call can cost is refused too.
        await signUpto({ max: 50_000n }),
        await signUpto({ to: WALLET }),
        await signUpto({ facilitator: WALLET }),
        await signUpto({ spender: WALLET }),
        await signUpto({ deadline: BigInt(Math.floor(Date.now() / 1000)) + 5n }),
        // An exact payment, where the price is a ceiling.
        await sign(),
      ];
      for (const payment of wrong) {
        const result = parse(
          await service.handle('weather', caller, call({ payment }), '{}'),
        ).result;
        expect(result.isError).toBe(true);
        expect(result.structuredContent.error).not.toBe('Payment required');
      }
      const forged = await signUpto();
      forged.payload.signature = (await signUpto()).payload.signature;
      expect(
        parse(await service.handle('weather', caller, call({ payment: forged }), '{}')).result
          .structuredContent.error,
      ).toMatch(/signature/);

      chain.allowance = 19_999n;
      expect(
        parse(await service.handle('weather', caller, call({ payment: await signUpto() }), '{}'))
          .result.structuredContent.error,
      ).toMatch(/Permit2/);

      expect(forward).not.toHaveBeenCalled();
      expect(chain.sent).toHaveLength(0);
    });

    /**
     * A payer that never approved Permit2 and holds no ETH to do it (an
     * agent's wallet holds USDC and nothing else) signs the approval too, and
     * the relayer carries it with the payment. What must hold: only the
     * payer's own leave, for Permit2, for this payment's maximum, is carried;
     * and a leave the payer already gave on chain is never overwritten.
     */
    describe('for a payer who has not approved Permit2', () => {
      const withPermit = async (
        overrides: Partial<SponsoredPermit> & { asset?: string; by?: typeof payer } = {},
      ) => {
        const payment: any = await signUpto();
        const { asset, by, ...fields } = overrides;
        const permit = {
          owner: payer.address,
          spender: PERMIT2_ADDRESS,
          value: 20_000n,
          nonce: 0n,
          deadline: BigInt(Math.floor(Date.now() / 1000)) + 110n,
          ...fields,
        };
        const signature =
          fields.signature ?? (await (by ?? payer).signTypedData(permitTypedData(permit) as any));
        payment.extensions = {
          [EIP2612_GAS_SPONSORING]: {
            info: {
              from: permit.owner,
              asset: asset ?? usdcAddress(),
              spender: permit.spender,
              amount: permit.value.toString(),
              nonce: permit.nonce.toString(),
              deadline: permit.deadline.toString(),
              signature,
              version: '1',
            },
          },
        };
        return payment;
      };
      const sentCall = () => {
        const tx = parseTransaction(chain.sent[0] as any);
        return decodeFunctionData({ abi: UPTO_PROXY_ABI, data: tx.data! });
      };

      it('says in its terms that it carries the approval', async () => {
        const { service } = build({ row: metered(), upto: true });
        const required = parse(await service.handle('weather', caller, call(), '{}')).result
          .structuredContent;
        expect(required.extensions[EIP2612_GAS_SPONSORING].info.version).toBe('1');
        expect(required.accepts[0].extra.gasSponsoring).toEqual([EIP2612_GAS_SPONSORING]);

        // An exact price needs no Permit2, so nothing is said there.
        const exact = build({ upto: true });
        const plain = parse(await exact.service.handle('weather', caller, call(), '{}')).result
          .structuredContent;
        expect(plain.extensions[EIP2612_GAS_SPONSORING]).toBeUndefined();
      });

      it('puts the signed approval on chain with the payment, for what the call used', async () => {
        chain.allowance = 0n;
        const { service } = build({ row: metered(), upto: true });
        used('1');
        const payment = await withPermit();

        const result = parse(
          await service.handle('weather', caller, call({ payment }), '{}'),
        ).result;

        expect(result.content[0].text).toBe('sunny');
        const sent = sentCall();
        expect(sent.functionName).toBe('settleWithPermit');
        const [permit, , amount, owner] = sent.args as unknown as any[];
        expect(permit.value).toBe(20_000n);
        expect(amount).toBe(10_000n);
        expect(owner).toBe(payer.address);
        const signature = payment.extensions[EIP2612_GAS_SPONSORING].info.signature as string;
        expect(permit.r).toBe(signature.slice(0, 66));
        expect(permit.s).toBe(`0x${signature.slice(66, 130)}`);
        expect(permit.v).toBe(parseInt(signature.slice(130), 16));
      });

      it('leaves an approval the payer already gave alone', async () => {
        // The payer let Permit2 spend more than this payment; a permit for
        // this payment's maximum would cut that down.
        const { service } = build({ row: metered(), upto: true });
        used('1');
        await service.handle('weather', caller, call({ payment: await withPermit() }), '{}');
        expect(sentCall().functionName).toBe('settle');
      });

      it('does not call the server for an approval that is not the payer’s for this payment', async () => {
        chain.allowance = 0n;
        const { service } = build({ row: metered(), upto: true });
        const stranger = privateKeyToAccount(generatePrivateKey());
        const wrong = [
          // Leave for somebody else to spend.
          await withPermit({ spender: WALLET }),
          // More than the payment: "typically MaxUint" in x402's example, refused by its proxy.
          await withPermit({ value: 2n ** 256n - 1n }),
          await withPermit({ value: 19_999n }),
          await withPermit({ owner: stranger.address, by: stranger }),
          await withPermit({ by: stranger }),
          await withPermit({ deadline: BigInt(Math.floor(Date.now() / 1000)) + 5n }),
          await withPermit({ asset: WALLET }),
          await withPermit({ signature: '0x1234' }),
          // Signed over a nonce the token has moved past.
          await withPermit({ nonce: 7n }),
        ];
        for (const payment of wrong) {
          const result = parse(
            await service.handle('weather', caller, call({ payment }), '{}'),
          ).result;
          expect(result.isError).toBe(true);
          expect(result.structuredContent.error).toMatch(/EIP-2612 permit/);
        }
        expect(forward).not.toHaveBeenCalled();
        expect(chain.sent).toHaveLength(0);
      });

      it('lets the relayer’s key sign that call and no other on the proxy', () => {
        const policy = turnkeyUptoPolicy({ relayerAddress: RELAYER });
        expect(policy.condition).toContain(`eth.tx.to == '${UPTO_PROXY_ADDRESS.toLowerCase()}'`);
        expect(policy.condition).toContain(
          `(eth.tx.data[0..10] == '${UPTO_SETTLE_SELECTOR}' || eth.tx.data[0..10] == '${UPTO_SETTLE_WITH_PERMIT_SELECTOR}')`,
        );
        expect(UPTO_SETTLE_WITH_PERMIT_SELECTOR).not.toBe(UPTO_SETTLE_SELECTOR);
      });
    });

    it('does not run a repeat, and reports what the first call used', async () => {
      const { service } = build({ row: metered(), upto: true });
      used('1');
      const payment = await signUpto();
      await service.handle('weather', caller, call({ payment }), '{}');
      forward.mockClear();

      const repeat = parse(await service.handle('weather', caller, call({ payment }), '{}'));

      expect(forward).not.toHaveBeenCalled();
      expect(chain.sent).toHaveLength(1);
      expect(repeat.error.data).toMatchObject({
        reason: 'key_used',
        charged: { amount: '10000', unit: usdcUnit() },
      });
    });

    it('simulates the settlement for the whole maximum before the work', async () => {
      const { service } = build({ row: metered(), upto: true });
      used('1');
      chain.simulated.length = 0;
      await service.handle('weather', caller, call({ payment: await signUpto() }), '{}');
      expect(chain.simulated).toHaveLength(1);
      // settle(...) on the proxy, with the signed maximum as the amount.
      expect(chain.simulated[0].slice(0, 10)).toBe(UPTO_SETTLE_SELECTOR);
    });

    it('is not offered until the upto switch is on, and an exact server stays exact', async () => {
      const off = build({ row: metered() });
      const refused = parse(
        await off.service.handle('weather', caller, call({ payment: await signUpto() }), '{}'),
      );
      expect(refused.error.data.reason).toBe('unsupported_method');
      expect(refused.error.data.basis).toBe('max');

      const exact = build({ upto: true });
      const result = parse(
        await exact.service.handle('weather', caller, call({ payment: await signUpto() }), '{}'),
      ).result;
      expect(result.structuredContent.accepts[0].scheme).toBe('exact');
      expect(forward).not.toHaveBeenCalled();
    });
  });
});
