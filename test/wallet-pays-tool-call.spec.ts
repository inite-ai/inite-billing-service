import { getAddress, keccak256, verifyTypedData, type Hex, type PublicClient } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { McpProxyService } from '../src/mcp/mcp-proxy.service';
import { McpX402Calls } from '../src/mcp/mcp-x402-calls';
import { CREDIT_UNIT, PAID_CALLS, boundNonce, termsHash } from '../src/mcp/paid-calls';
import { Relayer } from '../src/adapters/crypto/x402/relayer';
import { AgentPaymentsService, PaymentRefused } from '../src/wallet/agent-payments.service';
import { toolCallText, toolTerms, validToolKey } from '../src/wallet/tool-payment';
import { turnCalls } from './helpers/x402-claims-fake';

const forward = jest.fn();
// Only the DNS-resolving check is faked. The address judgement stays the real
// one: the wallet's seller-URL check reads it from this same module.
jest.mock('../src/workers/ssrf-guard', () => ({
  ...jest.requireActual('../src/workers/ssrf-guard'),
  assertPublicUrl: jest.fn().mockResolvedValue({ ok: true, addresses: ['203.0.113.10'] }),
}));
jest.mock('../src/workers/pinned-post', () => ({
  postToPinnedAddress: (...args: any[]) => forward(...args),
}));

/**
 * The payer and the payee of this repository, put end to end: an INITE
 * wallet signs the payment for a tool call, and the MCP gateway takes it.
 *
 * Both sides are the real code. The wallet's key is a local one in place of
 * Turnkey, and the chain is faked. What must hold: what the wallet hands the
 * agent is, as it is, what the gateway accepts for that call and no other;
 * and the agent's limits bind a tool call as they bind a URL.
 */
describe('an INITE wallet pays for a tool call on the gateway', () => {
  const CALLS = getAddress('0x4444444444444444444444444444444444444444');
  const RELAYER = getAddress('0x3333333333333333333333333333333333333333');
  const owner = privateKeyToAccount(generatePrivateKey());
  const KEY = 'call_0123456789abcdef';
  const SERVER = 'https://93.184.216.34/mcp/weather';

  const chain = { sent: [] as Hex[], allowance: 10_000_000n };
  const client = {
    verifyTypedData: (args: any) => verifyTypedData(args),
    readContract: async ({ functionName }: any) =>
      functionName === 'authorizationState'
        ? false
        : functionName === 'nonceBitmap'
          ? 0n
          : functionName === 'allowance'
            ? chain.allowance
            : functionName === 'nonces'
              ? 0n
              : 10_000_000n,
    call: async () => ({ data: '0x' }),
    estimateGas: async () => 80_000n,
    estimateFeesPerGas: async () => ({ maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1n }),
    getTransactionCount: async () => chain.sent.length,
    sendRawTransaction: async ({ serializedTransaction }: any) => {
      chain.sent.push(serializedTransaction);
      return keccak256(serializedTransaction);
    },
    waitForTransactionReceipt: async ({ hash }: any) => ({
      status: 'success',
      transactionHash: hash,
      gasUsed: 70_000n,
      effectiveGasPrice: 10_000_000n,
    }),
  } as unknown as PublicClient;

  /** The gateway, with a claims table that keeps its two unique indexes. */
  const gateway = (row: any = {}, upto = false) => {
    const rows: any[] = [];
    const x402Payment = {
      ...turnCalls(rows),
      create: async ({ data }: any) => {
        if (
          rows.some(
            (r) =>
              (r.payer === data.payer && r.nonce === data.nonce) ||
              (r.mcpServerId === data.mcpServerId && r.callKey === data.callKey),
          )
        ) {
          throw Object.assign(new Error('unique'), { code: 'P2002' });
        }
        const made = {
          id: `claim-${rows.length + 1}`,
          status: 'claimed',
          txHash: null,
          createdAt: new Date(),
          ...data,
        };
        rows.push(made);
        return made;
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
      delete: async () => undefined,
      deleteMany: async () => ({ count: 0 }),
    };
    const prisma: any = {
      mcpServer: {
        findFirst: jest.fn().mockResolvedValue({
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
          ...row,
        }),
      },
      mcpCall: { create: jest.fn().mockResolvedValue({ id: 'call-1' }) },
      paymentProvider: {
        findUnique: jest.fn().mockResolvedValue({
          isActive: true,
          config: {
            wallets: { BASE: getAddress('0x2222222222222222222222222222222222222222') },
            x402: { organizationId: 'org', relayerAddress: RELAYER, callsAddress: CALLS },
          },
        }),
      },
      x402Payment,
      $executeRaw: jest.fn(),
    };
    prisma.$transaction = async (fn: any) => fn(prisma);
    const config: any = {
      get: (k: string) =>
        k === 'MCP_PAID_CALLS_ENABLED' || k === 'MCP_X402_CALLS_ENABLED'
          ? 'true'
          : k === 'MCP_X402_UPTO_ENABLED'
            ? String(upto)
            : k === 'FRONTEND_URL'
              ? 'https://billing.test'
              : undefined,
    };
    const calls = new McpX402Calls(prisma, config);
    const signer = { address: RELAYER, signTransaction: async (unsigned: Hex) => unsigned };
    (calls as any).settlements.relayer = async () => new Relayer(signer as any, client);
    return new McpProxyService(
      prisma,
      {
        getBalance: jest.fn(async () => ({ balance: 0 })),
        chargeByKey: jest.fn(),
        consume: jest.fn(),
      } as any,
      { getUserEntitlementsByUserId: jest.fn().mockResolvedValue([]) } as any,
      { createSession: jest.fn().mockResolvedValue(null) } as any,
      config,
      undefined,
      calls,
    );
  };

  /** The wallet of a person, with one approved agent, and a ledger of what it signed. */
  const wallet = (limits: any = {}) => {
    const payments: any[] = [];
    const table = {
      findFirst: async ({ where }: any) =>
        payments.find((p) =>
          where.OR.some(
            (match: any) =>
              match.nonce === p.nonce ||
              (match.operationHash && match.operationHash === p.operationHash),
          ),
        ) ?? null,
      findMany: async () => [],
      create: async ({ data }: any) => {
        const made = { id: `pay-${payments.length + 1}`, status: 'signing', txHash: null, ...data };
        payments.push(made);
        return made;
      },
      update: async ({ where, data }: any) =>
        Object.assign(
          payments.find((p) => p.id === where.id),
          data,
        ),
      updateMany: async ({ where, data }: any) => {
        const row = payments.find((p) => p.id === where.id && where.status.in.includes(p.status));
        if (row) Object.assign(row, data);
        return { count: row ? 1 : 0 };
      },
      findUniqueOrThrow: async ({ where }: any) => payments.find((p) => p.id === where.id),
    };
    const prisma: any = {
      walletAgentPayment: table,
      wallet: { findUniqueOrThrow: async () => ({ agentDailyRaw: null, agentMonthlyRaw: null }) },
      walletAgent: { update: jest.fn() },
      $executeRaw: jest.fn(),
    };
    prisma.$transaction = async (fn: any) => fn(prisma);
    const spent = () =>
      payments
        .filter((p) => p.status === 'signing' || p.status === 'paid')
        .reduce((sum, p) => sum + BigInt(p.valueRaw), 0n);
    const agents: any = {
      enter: async () => ({
        wallet: { id: 'w-1', address: owner.address, subOrganizationId: 'sub-1' },
        agent: {
          id: 'agent-1',
          walletId: 'w-1',
          agentDid: 'did:web:auth.test:agents:a',
          status: 'active',
          limits: { perPayment: '2', daily: '3', monthly: '50', ...limits },
        },
      }),
      spentSince: async () => spent(),
      accountUrl: () => 'https://auth.test/account',
    };
    const service = new AgentPaymentsService(prisma, agents);
    // The agent's key, in place of Turnkey: it signs the EIP-712 text it is given.
    (service as any).signPayload = async (_w: unknown, _a: unknown, text: string) => {
      const td = JSON.parse(text);
      const { EIP712Domain: _domain, ...types } = td.types;
      return owner.signTypedData({
        domain: td.domain,
        types,
        primaryType: td.primaryType,
        message: td.message,
      });
    };
    (service as any).usdcBalance = async () => 10_000_000n;
    (service as any).client = async () => client;
    return { service, payments };
  };

  const caller = { userId: 'user-1', isService: false, roles: [] };
  const context = { ownerDid: 'did:owner', agentDid: 'did:web:auth.test:agents:a' } as any;
  const declares = {
    'io.modelcontextprotocol/clientCapabilities': {
      extensions: { [PAID_CALLS]: { methods: ['x402', 'prepaid'] } },
    },
  };
  const request = (meta: Record<string, unknown>, args: any = { city: 'Lisbon' }) => ({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'forecast', arguments: args, _meta: { ...declares, ...meta } },
  });
  const parse = (r: { body: string }) => JSON.parse(r.body);
  const sunny = (usage?: string) => ({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      result: {
        content: [{ type: 'text', text: 'sunny' }],
        ...(usage
          ? { _meta: { [PAID_CALLS]: { usage: { amount: usage, unit: CREDIT_UNIT } } } }
          : {}),
      },
    }),
  });
  const ask = (terms: unknown, over: any = {}) => ({
    server: SERVER,
    tool: 'forecast',
    arguments: { city: 'Lisbon' },
    paymentRequired: terms,
    maxAmount: '0.05',
    operationKey: KEY,
    ...over,
  });

  beforeEach(() => {
    forward.mockReset();
    forward.mockImplementation(async () => sunny());
    chain.sent.length = 0;
    chain.allowance = 10_000_000n;
    delete process.env.WALLET_UPTO_ENABLED;
  });

  /** The terms the gateway gives a call that chose x402 and carries no payment. */
  const refusedBy = async (service: McpProxyService) =>
    parse(
      await service.handle(
        'weather',
        caller,
        request({
          [PAID_CALLS]: {
            max: {
              amount: '50000',
              unit: 'eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
            },
            operationKey: KEY,
            method: 'x402',
          },
        }),
        '{}',
      ),
    ).result.structuredContent;

  it('2026-07-28: signs the first unpaid tool result and charges only on delivery', async () => {
    const service = gateway();
    const modern = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
    const send = async (meta: Record<string, unknown>) => {
      const body = request({ ...modern, ...meta });
      return parse(await service.handle('weather', caller, body, JSON.stringify(body)));
    };
    const first = await send({});
    expect(first.error).toBeUndefined();
    expect(first.result).toMatchObject({
      resultType: 'complete',
      isError: true,
      structuredContent: { x402Version: 2 },
    });
    const terms = first.result.structuredContent;
    expect(JSON.parse(first.result.content[0].text)).toEqual(terms);
    const statement = first.result._meta[PAID_CALLS];
    expect(statement.reason).toBe('payment_required');
    const row = statement.terms.find((t: any) => t.method === 'x402');
    expect(terms.extensions[PAID_CALLS].info.termsHash).toBe(row.termsHash);
    expect(forward).not.toHaveBeenCalled();
    expect(chain.sent).toHaveLength(0);
    const { service: payer } = wallet();
    const signed = await payer.signToolPayment(context, ask(terms));
    expect(signed.meta[PAID_CALLS]).toMatchObject({ binding: 'nonce', termsHash: row.termsHash });
    const answer = await send(signed.meta);
    expect(answer.result.resultType).toBe('complete');
    expect(answer.result._meta[PAID_CALLS].charged.amount).toBe('20000');
    expect(chain.sent).toHaveLength(1);
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it('signs what the gateway asked for, and the gateway takes it as it is', async () => {
    const service = gateway();
    const terms = await refusedBy(service);
    expect(forward).not.toHaveBeenCalled();

    const { service: payer, payments } = wallet();
    const signed = await payer.signToolPayment(context, ask(terms));
    expect(signed.signed).toMatchObject({ amount: '0.02', currency: 'USDC', payTo: CALLS });
    // Counted against the limits from the moment it is signed.
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ status: 'signing', valueRaw: '20000', payTo: CALLS });

    const result = parse(
      await service.handle('weather', caller, request(signed.meta), '{}'),
    ).result;
    expect(result.content[0].text).toBe('sunny');
    expect(result._meta[PAID_CALLS]).toMatchObject({
      method: 'x402',
      charged: { amount: '20000' },
      settlement: { payer: owner.address },
    });
    expect(chain.sent).toHaveLength(1);
    expect(chain.sent[0].toLowerCase()).toContain(CALLS.slice(2).toLowerCase());
  });

  it('names the terms it signed for, and the gateway charges under them or not at all', async () => {
    const service = gateway();
    const terms = await refusedBy(service);
    const stated = terms.extensions[PAID_CALLS].info;
    expect(stated.terms).toMatchObject({ tool: 'forecast', amount: '20000', payee: CALLS });

    const { service: payer } = wallet();
    const signed = await payer.signToolPayment(context, ask(terms));
    expect((signed.meta[PAID_CALLS] as any).termsHash).toBe(stated.termsHash);

    // The price changed after the wallet signed. Its ceiling still covers
    // the new one, so only the named terms stand between it and a charge it
    // did not read: refused with the terms in force, and nothing runs.
    const changed = gateway({ x402CreditPrice: '5000' });
    const now = parse(await changed.handle('weather', caller, request(signed.meta), '{}')).error;
    expect(now.data.reason).toBe('terms_changed');
    expect(now.data.terms.find((t: any) => t.method === 'x402').terms.amount).toBe('10000');
    expect(forward).not.toHaveBeenCalled();
    expect(chain.sent).toHaveLength(0);

    const result = parse(
      await service.handle('weather', caller, request(signed.meta), '{}'),
    ).result;
    expect(result._meta[PAID_CALLS]).toMatchObject({
      termsId: stated.terms.termsId,
      termsHash: stated.termsHash,
    });
  });

  it('signs for the terms themselves: the nonce is the public one of the terms and the key', async () => {
    const service = gateway();
    const terms = await refusedBy(service);
    const stated = terms.extensions[PAID_CALLS].info;

    const { service: payer } = wallet();
    const signed = await payer.signToolPayment(context, ask(terms));
    const said = signed.meta[PAID_CALLS] as any;
    const payment = signed.meta['x402/payment'] as any;
    expect(said).toMatchObject({ termsHash: stated.termsHash, binding: 'nonce' });
    expect(payment.payload.authorization.nonce).toBe(
      boundNonce(stated.termsHash, said.operationKey),
    );

    const result = parse(
      await service.handle('weather', caller, request(signed.meta), '{}'),
    ).result;
    expect(result._meta[PAID_CALLS].binding).toBe('nonce');
    expect(result._meta[PAID_CALLS].receipt).toMatchObject({ format: 'jws' });
  });

  it('signs nothing for a server that states one thing and asks for another', async () => {
    const terms = await refusedBy(gateway());
    const info = terms.extensions[PAID_CALLS].info;
    const lie = (change: any, rehash = true) => {
      const stated = { ...info.terms, ...change };
      return {
        ...terms,
        extensions: {
          ...terms.extensions,
          [PAID_CALLS]: {
            info: {
              ...info,
              terms: stated,
              termsHash: rehash ? termsHash(stated) : info.termsHash,
            },
          },
        },
      };
    };
    const { service: payer, payments } = wallet();
    const refusal = (given: unknown) =>
      payer.signToolPayment(context, ask(given)).then(
        () => 'signed',
        (e) => e.reason,
      );
    // Stated cheaper than what is asked; stated for another tool; a hash that is not the terms'.
    expect(await refusal(lie({ amount: '1' }))).toBe('terms_mismatch');
    expect(await refusal(lie({ tool: 'other' }))).toBe('terms_mismatch');
    expect(await refusal(lie({ payee: '0x' + '99'.repeat(20) }))).toBe('terms_mismatch');
    expect(await refusal(lie({ amount: '1' }, false))).toBe('terms_mismatch');
    expect(payments).toHaveLength(0);
  });

  it('reads the terms out of a paid-calls refusal too', async () => {
    const service = gateway();
    const refusal = parse(await service.handle('weather', caller, request({}), '{}')).error;
    expect(refusal.code).toBe(-32402);

    const { service: payer } = wallet();
    const signed = await payer.signToolPayment(context, ask(refusal.data));
    const result = parse(
      await service.handle('weather', caller, request(signed.meta), '{}'),
    ).result;
    expect(result.content[0].text).toBe('sunny');
  });

  it('signs a payment the gateway refuses for any other call', async () => {
    const service = gateway();
    const { service: payer } = wallet();
    const signed = await payer.signToolPayment(context, ask(await refusedBy(service)));

    // First the call it was signed for, so the key is taken.
    await service.handle('weather', caller, request(signed.meta), '{}');
    forward.mockClear();
    const other = parse(
      await service.handle('weather', caller, request(signed.meta, { city: 'Porto' }), '{}'),
    );
    expect(other.error).toBeDefined();
    expect(forward).not.toHaveBeenCalled();
    expect(chain.sent).toHaveLength(1);
  });

  it('signs the same payment again for the same call under the same key, counted once', async () => {
    const service = gateway();
    const terms = await refusedBy(service);
    const { service: payer, payments } = wallet();
    const first = await payer.signToolPayment(context, ask(terms));
    const again = await payer.signToolPayment(context, ask(terms));
    const nonce = (s: any) => s.meta['x402/payment'].payload.authorization.nonce;
    expect(nonce(again)).toBe(nonce(first));
    expect(payments).toHaveLength(1);

    // Other arguments are another call: another nonce, counted on its own.
    // (From a server that states no terms of its own: stated for Lisbon, they
    // would rightly not be signed for Porto.)
    const { [PAID_CALLS]: _stated, ...plain } = terms.extensions;
    await expect(
      payer.signToolPayment(
        context,
        ask({ ...terms, extensions: plain }, { arguments: { city: 'Porto' } }),
      ),
    ).rejects.toMatchObject({ reason: 'operation_conflict' });
    const other = await payer.signToolPayment(
      context,
      ask(
        { ...terms, extensions: plain },
        { arguments: { city: 'Porto' }, operationKey: KEY + '-porto' },
      ),
    );
    expect(nonce(other)).not.toBe(nonce(first));
    expect(payments).toHaveLength(2);
  });

  it('holds a tool call to the agent’s limits', async () => {
    const terms = await refusedBy(gateway());
    const refused = async (payer: AgentPaymentsService, over: any) =>
      payer.signToolPayment(context, ask(terms, over)).then(
        () => 'signed',
        (e) => (e instanceof PaymentRefused ? e.reason : `threw ${e.message}`),
      );

    expect(await refused(wallet().service, { maxAmount: '0.01' })).toBe('over_max_amount');
    expect(await refused(wallet({ perPayment: '0.01' }).service, {})).toBe('over_payment_limit');
    expect(await refused(wallet({ daily: '0.01', perPayment: '0.01' }).service, {})).toBe(
      'over_payment_limit',
    );
    expect(await refused(wallet({ payees: ['0x' + '99'.repeat(20)] }).service, {})).toBe(
      'payee_not_allowed',
    );
    expect(await refused(wallet({ merchants: ['https://other.example'] }).service, {})).toBe(
      'merchant_not_allowed',
    );
    expect(await refused(wallet().service, { operationKey: 'short' })).toBe(
      'invalid_operation_key',
    );
    expect(await refused(wallet().service, { operationKey: 'has spaces in the key!' })).toBe(
      'invalid_operation_key',
    );
    expect(await refused(wallet().service, { paymentRequired: { nothing: true } })).toBe(
      'unsupported_terms',
    );

    // The day's limit counts what was signed before.
    const day = wallet({ daily: '0.03' });
    expect(await refused(day.service, {})).toBe('signed');
    expect(await refused(day.service, { operationKey: 'call_another_0123456789' })).toBe(
      'over_daily_limit',
    );
  });

  it('pays a price that is a maximum, and the gateway settles what the call used', async () => {
    process.env.WALLET_UPTO_ENABLED = 'true';
    const service = gateway({ usagePriced: true }, true);
    const terms = await refusedBy(service);
    expect(terms.accepts[0].scheme).toBe('upto');

    // An agent approved before `upto` was possible has a key that cannot sign it.
    await expect(wallet().service.signToolPayment(context, ask(terms))).rejects.toMatchObject({
      reason: 'upto_not_approved',
    });

    const { service: payer } = wallet({ upto: true });
    const signed = await payer.signToolPayment(context, ask(terms));
    expect(signed.signed).toMatchObject({ amount: '0.02', basis: 'max' });

    forward.mockImplementation(async () => sunny('1'));
    const result = parse(
      await service.handle('weather', caller, request(signed.meta), '{}'),
    ).result;
    expect(result.content[0].text).toBe('sunny');
    // Half of the ceiling was used, and half is what was settled.
    expect(result._meta[PAID_CALLS].charged.amount).toBe('10000');
    // A Permit2 nonce is bound the same way.
    expect(result._meta[PAID_CALLS].binding).toBe('nonce');
    expect(chain.sent).toHaveLength(1);
  });

  it('knows a key, a call and the two forms of terms', () => {
    expect(validToolKey(KEY)).toBe(true);
    expect(validToolKey('too-short')).toBe(false);
    expect(validToolKey('x'.repeat(129))).toBe(false);
    expect(toolCallText('t', { b: 1, a: [2, { d: 1, c: 2 }] })).toBe(
      toolCallText('t', { a: [2, { c: 2, d: 1 }], b: 1 }),
    );
    expect(toolCallText('t', undefined)).toBe(toolCallText('t', {}));
    expect(() => toolTerms({ x402Version: 1, accepts: [] }, {})).toThrow(/version 2/);
    expect(() => toolTerms(null, {})).toThrow(/version 2/);
  });
});
