jest.mock('../src/wallet/x402-client', () => ({
  ...jest.requireActual('../src/wallet/x402-client'),
  checkSellerUrl: jest.fn(async (raw: string) => new URL(raw)),
  callSeller: jest.fn(),
  readTerms: jest.fn(),
}));
jest.mock('../src/wallet/agent-budget', () => ({
  ...jest.requireActual('../src/wallet/agent-budget'),
  lockFundingWallet: jest.fn(async () => undefined),
  sharedLimitExceeded: jest.fn(async () => null),
}));
jest.mock('../src/wallet/payee-did', () => ({
  ...jest.requireActual('../src/wallet/payee-did'),
  isPayeeOf: jest.fn(async () => false),
}));
jest.mock('../src/wallet/upto-pay', () => ({
  ...jest.requireActual('../src/wallet/upto-pay'),
  planUpto: jest.fn(),
  uptoPayloads: jest.fn(),
  uptoHeader: jest.fn(() => ({ 'payment-signature': 'upto' })),
  walletUptoEnabled: () => true,
}));
jest.mock('../src/adapters/crypto/crypto-config', () => ({
  ...jest.requireActual('../src/adapters/crypto/crypto-config'),
  loadCryptoSettings: jest.fn(async () => ({ rpcUrls: { BASE: 'https://rpc.example' } })),
}));

import { getAddress } from 'viem';
import { operationHash } from '../src/wallet/payment-binding';
import { AgentPaymentsService, PaymentRefused } from '../src/wallet/agent-payments.service';
import * as relayerModule from '../src/adapters/crypto/x402/relayer';
import { usdcAddress } from '../src/adapters/crypto/x402/protocol';
import { PERMIT2_ADDRESS } from '../src/adapters/crypto/x402/upto';
import { X402ClientError, callSeller, readTerms } from '../src/wallet/x402-client';
import { lockFundingWallet } from '../src/wallet/agent-budget';
import { planUpto, uptoPayloads } from '../src/wallet/upto-pay';

/**
 * What an agent's payment passes between the seller's terms and a signature:
 * the checks, the record made under the wallet lock, and the settling of
 * authorizations that lapsed. The end-to-end suites (wallet-agents,
 * wallet-pays-tool-call) cover the paths a payment usually takes; these are
 * the ones they do not reach: a refused payment that was never reconciled, a
 * payment taking its room again after it expired, the month's limit, a lapsed
 * authorization read from the chain, a signer that fails, a price that is a
 * maximum, and the chain reads themselves.
 */
describe('agent payments: the reservation and what precedes the signature', () => {
  const SHOP = getAddress('0x5555555555555555555555555555555555555555');
  const WALLET = getAddress('0x1111111111111111111111111111111111111111');
  const SIGNATURE = `0x${'11'.repeat(65)}` as `0x${string}`;
  const KEY = 'order-2026-12-25-article-1';

  const wallet: any = { id: 'w1', address: WALLET, subOrganizationId: 'sub-1' };
  const agent: any = {
    id: 'a1',
    walletId: 'w1',
    agentDid: 'did:web:auth.example:agents:1',
    status: 'active',
    limits: { perPayment: '2', daily: '3', monthly: '50' },
    apiPublicKey: 'pub',
    apiPrivateKey: 'priv',
  };
  const terms = (over: Record<string, unknown> = {}) => ({
    version: 2,
    scheme: 'exact',
    amount: 1_000_000n,
    payTo: SHOP,
    maxTimeoutSeconds: 300,
    accepted: { scheme: 'exact' },
    ...over,
  });

  const build = (over: { earlier?: any; lapsed?: any[]; spent?: [bigint, bigint] } = {}) => {
    const prisma: any = {
      walletAgentPayment: {
        findMany: jest.fn(async () => over.lapsed ?? []),
        findFirst: jest.fn(async () => over.earlier ?? null),
        update: jest.fn(async ({ where, data }: any) => ({ ...over.earlier, ...where, ...data })),
        updateMany: jest.fn(async () => ({ count: 1 })),
        findUniqueOrThrow: jest.fn(async () => over.earlier ?? null),
        create: jest.fn(async ({ data }: any) => ({ id: 'p-new', txHash: null, ...data })),
      },
      walletAgent: { update: jest.fn(async () => agent) },
    };
    prisma.$transaction = jest.fn((fn: any) => fn(prisma));
    const spent = over.spent ?? [0n, 0n];
    const agents: any = {
      enter: jest.fn(async () => ({ wallet, agent })),
      accountUrl: () => 'https://billing.example/account',
      spentSince: jest.fn().mockResolvedValueOnce(spent[0]).mockResolvedValueOnce(spent[1]),
    };
    const service = new AgentPaymentsService(prisma, agents);
    // The chain's clock is well past every window these tests let lapse.
    const chain = {
      getBlock: jest.fn(async () => ({
        number: 77n,
        timestamp: BigInt(Math.floor((Date.now() + 600_000) / 1000)),
      })),
      readContract: jest.fn(async (_call: any): Promise<any> => false),
    };
    (service as any).usdcBalance = jest.fn(async () => 10_000_000n);
    (service as any).client = jest.fn(async () => chain);
    (service as any).signPayload = jest.fn(async () => SIGNATURE);
    jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
    jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    return { service, prisma, agents, chain };
  };

  const pay = (service: AgentPaymentsService, extra: Record<string, unknown> = {}) =>
    service.pay({} as any, {
      url: 'https://shop.example/article',
      maxAmount: '2',
      operationKey: KEY,
      ...extra,
    });
  const refusal = async (work: Promise<unknown>): Promise<PaymentRefused> => {
    const error = await work.then(
      () => null,
      (e) => e,
    );
    expect(error).toBeInstanceOf(PaymentRefused);
    return error;
  };

  beforeEach(() => {
    (callSeller as jest.Mock).mockReset();
    (callSeller as jest.Mock)
      .mockResolvedValueOnce({ status: 402, headers: {}, body: '' })
      .mockResolvedValueOnce({ status: 200, headers: {}, body: 'the article' });
    (readTerms as jest.Mock).mockReset();
    (readTerms as jest.Mock).mockReturnValue(terms());
    (lockFundingWallet as jest.Mock).mockClear();
    (planUpto as jest.Mock).mockReset();
    (uptoPayloads as jest.Mock).mockReset();
  });

  it('a new payment is recorded under the wallet lock before it is signed, then marked paid', async () => {
    const { service, prisma } = build();
    const order: string[] = [];
    (lockFundingWallet as jest.Mock).mockImplementationOnce(async () => void order.push('lock'));
    prisma.walletAgentPayment.create.mockImplementationOnce(async ({ data }: any) => {
      order.push('record');
      return { id: 'p-new', txHash: null, ...data };
    });
    (service as any).signPayload = jest.fn(async () => {
      order.push('sign');
      return SIGNATURE;
    });

    const result = await pay(service);

    expect(order).toEqual(['lock', 'record', 'sign']);
    expect(lockFundingWallet).toHaveBeenCalledWith(prisma, 'w1');
    expect(prisma.walletAgentPayment.create.mock.calls[0][0].data).toMatchObject({
      agentId: 'a1',
      operationHash: operationHash('w1', KEY),
      url: 'https://shop.example/article',
      merchant: 'https://shop.example',
      payTo: SHOP,
      valueRaw: '1000000',
    });
    expect(prisma.walletAgentPayment.update).toHaveBeenCalledWith({
      where: { id: 'p-new' },
      data: { status: 'paid', httpStatus: 200 },
    });
    expect(result.paid).toEqual({
      amount: '1',
      currency: 'USDC',
      payTo: SHOP,
      transaction: null,
    });
  });

  it('a refused payment whose authorization lapsed and was not reconciled blocks its repeat', async () => {
    const { service, prisma } = build({
      earlier: {
        id: 'p1',
        agentId: 'a1',
        status: 'refused',
        operationHash: null,
        validBefore: new Date(Date.now() - 60_000),
      },
    });
    // The repeat derives the same nonce, so the row is found by it.
    prisma.walletAgentPayment.findFirst.mockImplementation(async ({ where }: any) => ({
      id: 'p1',
      agentId: 'a1',
      status: 'refused',
      operationHash: null,
      nonce: where.OR[0].nonce,
      validBefore: new Date(Date.now() - 60_000),
    }));

    const error = await refusal(pay(service));

    expect(error.reason).toBe('payment_unresolved');
    expect(prisma.walletAgentPayment.create).not.toHaveBeenCalled();
    expect((service as any).signPayload).not.toHaveBeenCalled();
  });

  it('the same key on other terms is refused with operation_conflict and nothing is signed', async () => {
    // The key's row, found by the key: its nonce is of the terms it was made on.
    for (const status of ['paid', 'signing', 'refused', 'expired']) {
      const { service, prisma } = build();
      prisma.walletAgentPayment.findFirst.mockImplementation(async () => ({
        id: 'p1',
        agentId: 'a1',
        status,
        operationHash: operationHash('w1', KEY),
        nonce: `0x${'ee'.repeat(32)}`,
        validBefore: new Date(Date.now() + 60_000),
      }));
      (callSeller as jest.Mock).mockReset();
      (callSeller as jest.Mock).mockResolvedValueOnce({ status: 402, headers: {}, body: '' });

      const error = await refusal(pay(service));

      expect(error.reason).toBe('operation_conflict');
      expect(prisma.walletAgentPayment.findFirst.mock.calls[0][0].where.OR).toEqual([
        { nonce: expect.any(String) },
        { operationHash: operationHash('w1', KEY) },
      ]);
      expect((service as any).signPayload).not.toHaveBeenCalled();
      expect(prisma.walletAgentPayment.create).not.toHaveBeenCalled();
      expect(prisma.walletAgentPayment.update).not.toHaveBeenCalled();
      expect(prisma.walletAgentPayment.updateMany).not.toHaveBeenCalled();
      expect(callSeller).toHaveBeenCalledTimes(1);
    }
  });

  it('a payment that expired under the same key takes its room again in its own row', async () => {
    const { service, prisma } = build();
    prisma.walletAgentPayment.findFirst.mockImplementation(async ({ where }: any) => ({
      id: 'p1',
      agentId: 'a1',
      status: 'expired',
      operationHash: null,
      nonce: where.OR[0].nonce,
      validBefore: new Date(Date.now() - 3_600_000),
      error: 'old',
    }));

    await pay(service);

    expect(prisma.walletAgentPayment.create).not.toHaveBeenCalled();
    const retake = prisma.walletAgentPayment.update.mock.calls[0][0];
    expect(retake.where).toEqual({ id: 'p1' });
    expect(retake.data).toMatchObject({
      status: 'signing',
      operationHash: operationHash('w1', KEY),
      error: null,
    });
    expect(retake.data.createdAt).toBeInstanceOf(Date);
    expect(retake.data.validBefore.getTime()).toBeGreaterThan(Date.now());
  });

  it('the day and the month limits are counted with what the agent already spent', async () => {
    const day = build({ spent: [2_500_000n, 2_500_000n] });
    expect((await refusal(pay(day.service))).reason).toBe('over_daily_limit');
    expect(day.prisma.walletAgentPayment.create).not.toHaveBeenCalled();

    (callSeller as jest.Mock).mockReset();
    (callSeller as jest.Mock).mockResolvedValueOnce({ status: 402, headers: {}, body: '' });
    const month = build({ spent: [0n, 49_500_000n] });
    const error = await refusal(pay(month.service));
    expect(error.reason).toBe('over_monthly_limit');
    expect(error.message).toBe("This would pass the agent's limit of 50 a month (49.5 spent)");
    expect(month.prisma.walletAgentPayment.create).not.toHaveBeenCalled();
  });

  it('lapsed authorizations are settled from the chain before a new one is recorded', async () => {
    const row = (id: string, status: string, nonce: string) => ({
      id,
      status,
      nonce,
      validBefore: new Date(Date.now() - 60_000),
      updatedAt: new Date(Date.now() - 120_000),
    });
    const used = row('p-used', 'refused', `0x${'aa'.repeat(32)}`);
    const unused = row('p-unused', 'signing', `0x${'bb'.repeat(32)}`);
    const viaPermit2 = row('p-permit2', 'refused', `0x${'00'.repeat(31)}01`);
    const { service, prisma, chain } = build({ lapsed: [used, unused, viaPermit2] });
    chain.readContract.mockImplementation(async (call: any) => {
      if (call.address === usdcAddress()) return call.args[1] === used.nonce;
      // Permit2's bitmap: bit 1 of word 0 is the third row's nonce.
      return call.address === PERMIT2_ADDRESS ? 2n : false;
    });

    await pay(service);

    expect(prisma.walletAgentPayment.findMany).toHaveBeenCalledWith({
      where: {
        agent: { walletId: 'w1', kind: 'agent' },
        status: { in: ['refused', 'signing'] },
        validBefore: { lte: expect.any(Date) },
      },
      orderBy: { validBefore: 'asc' },
      take: 10,
    });
    const settled = prisma.walletAgentPayment.updateMany.mock.calls.map((c: any[]) => c[0]);
    expect(settled).toEqual([
      {
        where: {
          id: 'p-used',
          status: 'refused',
          validBefore: used.validBefore,
          updatedAt: used.updatedAt,
        },
        data: { status: 'paid' },
      },
      {
        where: {
          id: 'p-unused',
          status: 'signing',
          validBefore: unused.validBefore,
          updatedAt: unused.updatedAt,
        },
        data: { status: 'expired' },
      },
      {
        where: {
          id: 'p-permit2',
          status: 'refused',
          validBefore: viaPermit2.validBefore,
          updatedAt: viaPermit2.updatedAt,
        },
        data: { status: 'paid' },
      },
    ]);
    // Settled first, recorded after.
    expect(prisma.walletAgentPayment.updateMany.mock.invocationCallOrder[2]).toBeLessThan(
      prisma.walletAgentPayment.create.mock.invocationCallOrder[0],
    );
  });

  it('a lapsed authorization the chain cannot be asked about is left as it is', async () => {
    const { service, prisma, chain } = build({
      lapsed: [
        {
          id: 'p1',
          status: 'refused',
          nonce: `0x${'aa'.repeat(32)}`,
          validBefore: new Date(Date.now() - 60_000),
          updatedAt: new Date(),
        },
      ],
    });
    chain.readContract.mockRejectedValue(new Error('rpc down'));

    await pay(service);

    expect(prisma.walletAgentPayment.updateMany).not.toHaveBeenCalled();
    expect(prisma.walletAgentPayment.create).toHaveBeenCalledTimes(1);
  });

  it('refuses before anything is recorded: the payee, the balance', async () => {
    const payee = build();
    const mismatch = await refusal(pay(payee.service, { payeeDid: 'did:web:shop.example' }));
    expect(mismatch.reason).toBe('payee_address_mismatch');
    expect(mismatch.extra).toEqual({ amount: '1', payTo: SHOP });
    expect(payee.prisma.walletAgentPayment.create).not.toHaveBeenCalled();

    (callSeller as jest.Mock).mockReset();
    (callSeller as jest.Mock).mockResolvedValueOnce({ status: 402, headers: {}, body: '' });
    const poor = build();
    (poor.service as any).usdcBalance = jest.fn(async () => 500_000n);
    const funds = await refusal(pay(poor.service));
    expect(funds.reason).toBe('insufficient_funds');
    expect(funds.message).toBe(
      'The wallet holds 0.5 USDC; the site asks 1. The owner can top it up at https://billing.example/account',
    );
    expect(poor.prisma.walletAgentPayment.create).not.toHaveBeenCalled();
  });

  it('a signer that fails leaves the reservation in place and refuses', async () => {
    const { service, prisma } = build();
    (service as any).signPayload = jest.fn(async () => {
      throw new Error('turnkey 500');
    });

    const error = await refusal(pay(service));

    expect(error.reason).toBe('signing_failed');
    expect(error.message).toBe('The wallet refused to sign this payment');
    expect(prisma.walletAgentPayment.create).toHaveBeenCalledTimes(1);
    expect(prisma.walletAgentPayment.update).not.toHaveBeenCalled();
    expect((service as any).logger.warn).toHaveBeenCalledWith(
      'Agent did:web:auth.example:agents:1 could not sign: turnkey 500',
    );
  });

  describe('a price that is a maximum', () => {
    const upto = { perPayment: '2', daily: '3', monthly: '50', upto: true };

    beforeEach(() => {
      (readTerms as jest.Mock).mockReturnValue(terms({ scheme: 'upto' }));
    });
    afterEach(() => {
      agent.limits = { perPayment: '2', daily: '3', monthly: '50' };
    });

    it('is refused for an agent approved for exact payments only', async () => {
      const { service } = build();
      const error = await refusal(pay(service));
      expect(error.reason).toBe('upto_not_approved');
      expect(planUpto).not.toHaveBeenCalled();
    });

    it('is refused when Permit2 has no leave and none can be signed', async () => {
      agent.limits = upto;
      (planUpto as jest.Mock).mockRejectedValue(new X402ClientError('Permit2 is not approved'));
      const { service, prisma } = build();

      const error = await refusal(pay(service));

      expect(error.reason).toBe('permit2_not_approved');
      expect(error.message).toBe('Permit2 is not approved');
      expect(error.extra).toEqual({ amount: '1' });
      expect(prisma.walletAgentPayment.create).not.toHaveBeenCalled();
    });

    it('signs the payment and the leave for Permit2, each with the agent key', async () => {
      agent.limits = upto;
      (planUpto as jest.Mock).mockResolvedValue({ payment: {}, permit: {} });
      (uptoPayloads as jest.Mock).mockReturnValue({ payment: 'the payment', permit: 'the leave' });
      const { service, chain } = build();

      const result = await pay(service);

      expect((planUpto as jest.Mock).mock.calls[0][0]).toBe(chain);
      expect((service as any).signPayload.mock.calls).toEqual([
        [wallet, agent, 'the payment'],
        [wallet, agent, 'the leave'],
      ]);
      expect((result.paid as any).basis).toBe('max');
    });
  });

  describe('the chain reads', () => {
    const reader = () => {
      const client = {
        getBlock: jest.fn(async () => ({ number: 77n, timestamp: 1_800_000_000n })),
        readContract: jest.fn(async (call: any) =>
          call.functionName === 'balanceOf' ? 3_000_000n : true,
        ),
      };
      const baseClient = jest
        .spyOn(relayerModule, 'baseClient')
        .mockImplementation(() => client as any);
      return { client, baseClient };
    };
    afterEach(() => jest.restoreAllMocks());

    it('the balance is USDC balanceOf on the configured RPC', async () => {
      const { client, baseClient } = reader();
      const service = new AgentPaymentsService({} as any, {} as any);

      expect(await service.usdcBalance(WALLET)).toBe(3_000_000n);
      expect(baseClient).toHaveBeenCalledWith('https://rpc.example');
      expect(client.readContract).toHaveBeenCalledWith({
        address: usdcAddress(),
        abi: relayerModule.USDC_ABI,
        functionName: 'balanceOf',
        args: [WALLET],
      });
    });

    it('whether an authorization was used is read in the block whose time is returned', async () => {
      const { client } = reader();
      const service = new AgentPaymentsService({} as any, {} as any);
      const nonce = `0x${'cc'.repeat(32)}` as `0x${string}`;

      expect(await service.authorization(WALLET, nonce)).toEqual({
        used: true,
        now: new Date(1_800_000_000_000),
      });
      expect(client.getBlock).toHaveBeenCalledWith({ blockTag: 'latest' });
      expect(client.readContract).toHaveBeenCalledWith({
        address: usdcAddress(),
        abi: relayerModule.USDC_ABI,
        functionName: 'authorizationState',
        args: [WALLET, nonce],
        blockNumber: 77n,
      });
    });

    it('the client payments are planned and reconciled with is the same RPC', async () => {
      const { client, baseClient } = reader();
      const service = new AgentPaymentsService({} as any, {} as any);

      expect(await (service as any).client()).toBe(client);
      expect(baseClient).toHaveBeenCalledWith('https://rpc.example');
    });
  });
});
