import { randomBytes, randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { getAddress } from 'viem';
import {
  AGENT_PAYMENT_EXPIRED_BUT_SPENT,
  AGENT_PAYMENT_NOT_ON_CHAIN,
  AGENT_PAYMENT_SPENT_WITHOUT_TRANSFER,
  AgentPaymentChainCheck,
} from '../src/wallet/agent-payment-chain-check';
import { CHAIN_SLACK_MS } from '../src/wallet/agent-payment-reservations';
import { AgentPaymentsService } from '../src/wallet/agent-payments.service';

/**
 * The scheduled comparison of agent payments with the chain, against the
 * real database. The chain is played: which nonces are spent, which have a
 * transfer, what time its latest block has, and whether it answers at all.
 */
const URL_ =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@localhost:5433/inite_billing_test?schema=billing';

describe('agent payments compared with the chain on a schedule (integration)', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: URL_ } } });
  const SHOP = getAddress('0x5555555555555555555555555555555555555555');
  const TX = `0x${'ab'.repeat(32)}`;
  const past = (ms: number) => new Date(Date.now() - ms);
  const nonce = () => `0x${randomBytes(32).toString('hex')}`;

  const chain = {
    used: new Set<string>(),
    exact: new Set<string>(),
    transfers: new Map<string, string>(),
    time: () => new Date(),
    down: false,
    asked: [] as string[],
  };
  let walletIds: string[];
  let person: { id: string; address: string };
  let own: { id: string; address: string };
  let agentId: string;
  let checkoutId: string;
  let check: AgentPaymentChainCheck;

  const wallet = async () => {
    const row = await prisma.wallet.create({
      data: {
        ownerDid: `did:key:z6Mk${randomUUID()}`,
        subOrganizationId: `sub-${randomUUID()}`,
        turnkeyWalletId: 'tw-1',
        address: getAddress(`0x${randomBytes(20).toString('hex')}`),
      },
    });
    walletIds.push(row.id);
    return row;
  };
  const delegated = (over: Record<string, unknown> = {}) =>
    prisma.walletAgentPayment.create({
      data: {
        agentId,
        url: 'https://shop.example/article',
        merchant: 'https://shop.example',
        payTo: SHOP,
        valueRaw: '1000000',
        nonce: nonce(),
        validBefore: past(10 * 60_000),
        ...over,
      } as any,
    });
  const selfOwned = (over: Record<string, unknown> = {}) =>
    prisma.walletPayment.create({
      data: {
        walletId: own.id,
        url: 'https://shop.example/article',
        call: { method: 'GET', headers: {} },
        terms: { version: 2, accepted: {}, maxTimeoutSeconds: 300 },
        payTo: SHOP,
        valueRaw: '1000000',
        nonce: nonce(),
        validAfter: past(20 * 60_000),
        validBefore: past(10 * 60_000),
        request: '{}',
        status: 'signing',
        ...over,
      } as any,
    });
  const items = () =>
    prisma.operatorItem.findMany({
      where: { kind: { startsWith: 'agent_payment_' } },
      orderBy: { createdAt: 'asc' },
    });
  const agentRow = (id: string) => prisma.walletAgentPayment.findUniqueOrThrow({ where: { id } });
  const ownRow = (id: string) => prisma.walletPayment.findUniqueOrThrow({ where: { id } });

  beforeEach(async () => {
    await prisma.operatorItem.deleteMany({ where: { kind: { startsWith: 'agent_payment_' } } });
    walletIds = [];
    person = await wallet();
    own = await wallet();
    const agent = (kind: string) =>
      prisma.walletAgent.create({
        data: {
          walletId: person.id,
          agentDid: `did:web:auth.example:agents:${randomUUID()}`,
          clientId: 'dcr_agent',
          kind,
          status: 'active',
          requested: {},
          limits: { perPayment: '2', daily: '3', monthly: '50' },
        },
      });
    agentId = (await agent('agent')).id;
    checkoutId = (await agent('checkout')).id;

    Object.assign(chain, {
      used: new Set(),
      exact: new Set(),
      transfers: new Map(),
      time: () => new Date(),
      down: false,
      asked: [],
    });
    // The payments service as it runs, on a played chain: its own settling of
    // lapsed rows and its own read of a nonce are what the sweeper calls.
    const payments = new AgentPaymentsService(prisma as any, {} as any);
    (payments as any).client = async () => {
      if (chain.down) throw new Error('rpc down');
      return {
        getBlock: async () => ({
          number: 100n,
          timestamp: BigInt(Math.floor(chain.time().getTime() / 1000)),
        }),
        readContract: async (call: any) => {
          if (call.functionName !== 'authorizationState') return 0n;
          chain.asked.push(call.args[1]);
          return chain.used.has(call.args[1]);
        },
      };
    };
    check = new AgentPaymentChainCheck(prisma as any, {
      nonceState: (w, n) => payments.nonceState(w, n),
      settleLapsed: (w) => payments.settleLapsed(w),
      landedTransfer: async (a) => (chain.transfers.get(a.nonce) as `0x${string}`) ?? null,
      exactUsed: async (_payer, n) => chain.exact.has(n),
    });
  });

  afterEach(async () => {
    await prisma.wallet.deleteMany({ where: { id: { in: walletIds } } });
  });
  afterAll(async () => {
    await prisma.operatorItem.deleteMany({ where: { kind: { startsWith: 'agent_payment_' } } });
    await prisma.$disconnect();
  });

  it('a wallet that never pays again: its rows without an end get one from the chain', async () => {
    const paid = await delegated({ status: 'signing' });
    const never = await delegated({ status: 'refused' });
    const ownPaid = await selfOwned({ status: 'signing' });
    const ownNever = await selfOwned({ status: 'refused' });
    chain.used = new Set([paid.nonce, ownPaid.nonce]);

    expect(await check.run()).toMatchObject({ settled: 4 });

    expect((await agentRow(paid.id)).status).toBe('paid');
    expect((await agentRow(never.id)).status).toBe('expired');
    expect((await ownRow(ownPaid.id)).status).toBe('paid');
    expect((await ownRow(ownNever.id)).status).toBe('expired');
  });

  it('unused inside the margin, a node behind, or a chain that does not answer: nothing is decided', async () => {
    const a = await delegated({ status: 'refused', validBefore: past(30_000) });
    const b = await selfOwned({ status: 'signing', validBefore: past(30_000) });
    const behind = await selfOwned({ status: 'refused' });
    chain.time = () => past(11 * 60_000);

    expect(await check.run()).toEqual({ settled: 0, verified: 0, mismatched: 0 });
    chain.time = () => new Date();
    chain.down = true;
    expect(await check.run()).toEqual({ settled: 0, verified: 0, mismatched: 0 });

    expect((await agentRow(a.id)).status).toBe('refused');
    expect((await ownRow(b.id)).status).toBe('signing');
    expect((await ownRow(behind.id)).status).toBe('refused');
  });

  it('a paid row with no transaction gets the one that paid it, and is looked up once', async () => {
    const row = await delegated({ status: 'paid' });
    const mine = await selfOwned({ status: 'paid' });
    chain.used = new Set([row.nonce, mine.nonce]);
    chain.transfers.set(row.nonce, TX);
    chain.transfers.set(mine.nonce, TX);

    expect(await check.run()).toEqual({ settled: 0, verified: 2, mismatched: 0 });

    expect(await agentRow(row.id)).toMatchObject({ status: 'paid', txHash: TX });
    expect((await agentRow(row.id)).chainCheckedAt).toBeInstanceOf(Date);
    expect(await ownRow(mine.id)).toMatchObject({ status: 'paid', txHash: TX });
    expect(await items()).toHaveLength(0);

    chain.asked = [];
    expect(await check.run()).toEqual({ settled: 0, verified: 0, mismatched: 0 });
    expect(chain.asked).toHaveLength(0);
  });

  it('paid here and never on chain: an operator item, once, and the row is left as it is', async () => {
    const row = await delegated({ status: 'paid', httpStatus: 200 });
    const mine = await selfOwned({ status: 'paid' });

    expect(await check.run()).toMatchObject({ mismatched: 2 });
    await check.run();

    expect(await agentRow(row.id)).toMatchObject({ status: 'paid', txHash: null });
    expect(await items()).toMatchObject([
      {
        kind: AGENT_PAYMENT_NOT_ON_CHAIN,
        detail: {
          ledger: 'wallet_agent_payments',
          paymentId: row.id,
          nonce: row.nonce,
          payer: person.address,
          recordedStatus: 'paid',
        },
      },
      {
        kind: AGENT_PAYMENT_NOT_ON_CHAIN,
        detail: { ledger: 'wallet_payments', paymentId: mine.id },
      },
    ]);
  });

  it('a paid row is not judged before the chain has passed its window', async () => {
    const row = await delegated({ status: 'paid' });
    chain.time = () => new Date(row.validBefore.getTime() + CHAIN_SLACK_MS - 1_000);

    expect(await check.run()).toEqual({ settled: 0, verified: 0, mismatched: 0 });
    expect((await agentRow(row.id)).chainCheckedAt).toBeNull();
    expect(await items()).toHaveLength(0);
  });

  it('expired here and spent on chain: an operator item, and the row counts as paid', async () => {
    const row = await delegated({ status: 'expired' });
    const fine = await delegated({ status: 'expired' });
    chain.used = new Set([row.nonce]);

    expect(await check.run()).toEqual({ settled: 0, verified: 1, mismatched: 1 });

    expect((await agentRow(row.id)).status).toBe('paid');
    expect(await agentRow(fine.id)).toMatchObject({ status: 'expired' });
    expect((await agentRow(fine.id)).chainCheckedAt).toBeInstanceOf(Date);
    expect(await items()).toMatchObject([
      { kind: AGENT_PAYMENT_EXPIRED_BUT_SPENT, detail: { paymentId: row.id } },
    ]);
  });

  it('a spent nonce with no transfer: a person looks at a recent exact payment only', async () => {
    const exact = await delegated({ status: 'paid' });
    const maximum = await delegated({ status: 'paid' });
    const old = await delegated({ status: 'paid', createdAt: past(5 * 60 * 60_000) });
    chain.used = new Set([exact.nonce, maximum.nonce, old.nonce]);
    chain.exact = new Set([exact.nonce, old.nonce]);

    expect(await check.run()).toEqual({ settled: 0, verified: 2, mismatched: 1 });

    expect(await items()).toMatchObject([
      { kind: AGENT_PAYMENT_SPENT_WITHOUT_TRANSFER, detail: { paymentId: exact.id } },
    ]);
  });

  it('a checkout charge and a paid row that has its transaction are not this check’s', async () => {
    const charge = await delegated({ agentId: checkoutId, status: 'signing' });
    const paidCharge = await delegated({ agentId: checkoutId, status: 'paid' });
    const withHash = await delegated({ status: 'paid', txHash: TX });

    expect(await check.run()).toEqual({ settled: 0, verified: 0, mismatched: 0 });

    expect((await agentRow(charge.id)).status).toBe('signing');
    expect((await agentRow(paidCharge.id)).chainCheckedAt).toBeNull();
    expect((await agentRow(withHash.id)).chainCheckedAt).toBeNull();
    expect(chain.asked).toHaveLength(0);
  });
});
