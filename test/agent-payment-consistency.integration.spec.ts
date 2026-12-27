jest.mock('../src/wallet/x402-client', () => ({
  ...jest.requireActual('../src/wallet/x402-client'),
  checkSellerUrl: jest.fn(async (raw: string) => new URL(raw)),
  callSeller: jest.fn(),
  readTerms: jest.fn(),
}));

import { randomBytes, randomUUID } from 'crypto';
import { ConflictException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { getAddress } from 'viem';
import { CHAIN_SLACK_MS } from '../src/wallet/agent-payment-reservations';
import { AgentPaymentsService } from '../src/wallet/agent-payments.service';
import { WalletAgentsService } from '../src/wallet/wallet-agents.service';
import { callSeller, readTerms } from '../src/wallet/x402-client';

/**
 * The three records of an agent's payment, against the real database: what
 * the person allowed (the agent's approval and its limits), what billing
 * wrote (`wallet_agent_payments`), and what the chain did (whether the
 * authorization's nonce was spent). The seller, the signer and the chain are
 * played here; the rows, the lock and the limits are the real ones.
 *
 * Each case is one way the three can part: the answer to a paid request is
 * lost, a repeat arrives while the first is in flight, the signer does not
 * answer, the chain and the record disagree, the agent is revoked or out of
 * room between an attempt and its repeat.
 */
const URL_ =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@localhost:5433/inite_billing_test?schema=billing';

describe('agent payments: the approval, the record and the chain (integration)', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: URL_ } } });
  const SHOP = getAddress('0x5555555555555555555555555555555555555555');
  const SIGNATURE = `0x${'11'.repeat(65)}` as `0x${string}`;
  const LIMITS = { perPayment: '2', daily: '3', monthly: '50' };
  const OK = { status: 200, headers: {}, body: 'the article', truncated: false };
  const REFUSED = { status: 402, headers: {}, body: 'already used', truncated: false };
  const LOST = new Error('socket hang up');

  /** The chain as the node reports it: the nonces spent, and its latest block's time. */
  const chain = { used: new Set<string>(), time: () => new Date() };
  /** Every payment header that reached the seller, as the nonce it carried. */
  let arrived: string[];
  /** What the seller does with a signed request; the unpaid one always gets the terms. */
  let seller: (nonce: string) => Promise<typeof OK> | typeof OK;
  let price: bigint;

  let ownerDid: string;
  let walletId: string;
  let agentId: string;
  let agents: WalletAgentsService;
  let service: AgentPaymentsService;
  let signer: jest.Mock;

  const context = () => ({
    ownerDid,
    agentDid: `did:web:auth.example:agents:${agentId}`,
    clientId: 'dcr_agent',
    requested: LIMITS as any,
  });
  const pay = (operationKey: string, path = '/article') =>
    service.pay(context(), { url: `https://shop.example${path}`, maxAmount: '2', operationKey });
  const rows = () =>
    prisma.walletAgentPayment.findMany({ where: { agentId }, orderBy: { createdAt: 'asc' } });
  const spentToday = async () =>
    (await agents.describe(await prisma.walletAgent.findUniqueOrThrow({ where: { id: agentId } })))
      .spent.today;
  const nonceOf = (headers: Record<string, string>) =>
    JSON.parse(Buffer.from(headers['payment-signature'], 'base64').toString('utf8')).payload
      .authorization.nonce as string;
  const lapse = (id: string) =>
    prisma.walletAgentPayment.update({
      where: { id },
      data: { validBefore: new Date(Date.now() - 1_000) },
    });

  beforeEach(async () => {
    ownerDid = `did:key:z6Mk${randomUUID()}`;
    agentId = randomUUID();
    const wallet = await prisma.wallet.create({
      data: {
        ownerDid,
        subOrganizationId: `sub-${randomUUID()}`,
        turnkeyWalletId: 'tw-1',
        address: getAddress(`0x${randomBytes(20).toString('hex')}`),
      },
    });
    walletId = wallet.id;
    await prisma.walletAgent.create({
      data: {
        id: agentId,
        walletId,
        agentDid: context().agentDid,
        clientId: 'dcr_agent',
        status: 'active',
        requested: LIMITS,
        limits: LIMITS,
        apiPublicKey: 'pub',
        apiPrivateKey: 'priv',
      },
    });

    agents = new WalletAgentsService(prisma as any, { get: () => undefined } as any);
    jest.spyOn(agents, 'resolve').mockResolvedValue({ live: true });
    service = new AgentPaymentsService(prisma as any, agents);
    signer = jest.fn(async () => SIGNATURE);
    (service as any).signPayload = signer;
    (service as any).usdcBalance = jest.fn(async () => 20_000_000n);
    (service as any).client = jest.fn(async () => ({
      getBlock: async () => ({
        number: 100n,
        timestamp: BigInt(Math.floor(chain.time().getTime() / 1000)),
      }),
      readContract: async (call: any) =>
        call.functionName === 'authorizationState' ? chain.used.has(call.args[1]) : 0n,
    }));
    jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
    jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);

    chain.used = new Set();
    chain.time = () => new Date();
    arrived = [];
    price = 1_000_000n;
    seller = () => OK;
    (readTerms as jest.Mock).mockImplementation(() => ({
      version: 2,
      scheme: 'exact',
      amount: price,
      payTo: SHOP,
      maxTimeoutSeconds: 300,
      accepted: { scheme: 'exact' },
    }));
    (callSeller as jest.Mock).mockImplementation(async (_url: URL, init: any) => {
      if (!init.headers['payment-signature']) return { ...REFUSED, body: '' };
      const nonce = nonceOf(init.headers);
      arrived.push(nonce);
      return seller(nonce);
    });
  });

  afterEach(async () => {
    await prisma.wallet.delete({ where: { id: walletId } });
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  describe('the transfer went through and the answer was lost', () => {
    it('the same key: the agent is told the payment is on chain, and a repeat pays nothing more', async () => {
      // The seller settles, and the connection drops before its answer.
      seller = (nonce) => {
        chain.used.add(nonce);
        throw LOST;
      };

      const first = await pay('purchase-0000000001');

      expect(first.paid).toMatchObject({ amount: '1', payTo: SHOP, delivered: false });
      expect(first.note).toMatch(/settled on chain/);
      expect(await rows()).toMatchObject([{ status: 'paid', valueRaw: '1000000' }]);

      seller = () => REFUSED;
      const again = await pay('purchase-0000000001');

      expect(again.paid).toMatchObject({ amount: '1', replayed: true });
      // One nonce, signed twice; USDC settles a nonce once.
      expect(new Set(arrived).size).toBe(1);
      expect(await rows()).toHaveLength(1);
      expect(await spentToday()).toBe('1');
    });

    it('the same key after the process stopped mid-payment: the row left at signing ends paid, counted once', async () => {
      seller = (nonce) => {
        chain.used.add(nonce);
        return OK;
      };
      await pay('purchase-0000000001');
      // The state a process leaves when it stops after the seller settled and before the row was written.
      const [row] = await rows();
      await prisma.walletAgentPayment.update({
        where: { id: row.id },
        data: { status: 'signing', httpStatus: null },
      });

      seller = () => REFUSED;
      const again = await pay('purchase-0000000001');

      expect(again.paid).toMatchObject({ amount: '1', delivered: false });
      expect(await rows()).toMatchObject([{ id: row.id, status: 'paid', nonce: row.nonce }]);
      expect(await spentToday()).toBe('1');
    });

    it('a new key is a new payment: a second nonce, counted, and stopped by the day limit', async () => {
      seller = (nonce) => {
        chain.used.add(nonce);
        throw LOST;
      };
      await pay('purchase-0000000001');
      await pay('purchase-0000000002');
      await pay('purchase-0000000003');

      expect(new Set(arrived).size).toBe(3);
      expect(await spentToday()).toBe('3');
      await expect(pay('purchase-0000000004')).rejects.toMatchObject({
        reason: 'over_daily_limit',
      });
      expect(await rows()).toHaveLength(3);
    });

    // One key is one payment. A seller that asks another amount on the repeat
    // is asking for another payment, and under the same key it gets none.
    it('the same key and another price is refused: nothing signed, nothing more counted', async () => {
      seller = (nonce) => {
        chain.used.add(nonce);
        throw LOST;
      };
      await pay('purchase-0000000001');
      price = 1_100_000n;

      await expect(pay('purchase-0000000001')).rejects.toMatchObject({
        reason: 'operation_conflict',
      });
      await expect(pay('purchase-0000000001', '/another')).rejects.toMatchObject({
        reason: 'operation_conflict',
      });

      expect(signer).toHaveBeenCalledTimes(1);
      expect(arrived).toHaveLength(1);
      expect(await rows()).toMatchObject([{ valueRaw: '1000000', status: 'paid' }]);
      expect(await spentToday()).toBe('1');

      // The same request on the first terms is still the first payment.
      price = 1_000_000n;
      seller = () => REFUSED;
      expect((await pay('purchase-0000000001')).paid).toMatchObject({ replayed: true });
      // And the purchase at the new price is made under a key of its own.
      price = 1_100_000n;
      seller = () => OK;
      expect((await pay('purchase-0000000002')).paid).toMatchObject({ amount: '1.1' });
    });
  });

  describe('a repeat arrives while the first is in flight', () => {
    it('one row and one nonce for both, counted once', async () => {
      const [a, b] = await Promise.all([pay('purchase-0000000001'), pay('purchase-0000000001')]);

      expect(signer).toHaveBeenCalledTimes(2);
      expect(new Set(arrived).size).toBe(1);
      expect(await rows()).toHaveLength(1);
      expect(await spentToday()).toBe('1');
      expect([a.paid, b.paid]).toEqual([
        expect.objectContaining({ amount: '1' }),
        expect.objectContaining({ amount: '1' }),
      ]);
    });

    it('the seller settles it for one and refuses the other: the row stays paid, with its transaction', async () => {
      const transaction = `0x${'ab'.repeat(32)}`;
      const settled = {
        ...OK,
        headers: {
          'payment-response': Buffer.from(JSON.stringify({ success: true, transaction })).toString(
            'base64',
          ),
        },
      };
      // The first to arrive is settled at once; the second is refused after
      // it, while the node this server reads does not show the nonce spent yet.
      let seen = 0;
      seller = async () => {
        if (++seen === 1) return settled;
        await new Promise((resolve) => setTimeout(resolve, 300));
        return REFUSED;
      };

      await Promise.all([pay('purchase-0000000001'), pay('purchase-0000000001')]);

      expect(await rows()).toMatchObject([{ status: 'paid', txHash: transaction }]);
    });
  });

  describe('the signer does not answer', () => {
    it('the payment is refused and its room stays taken until the chain says it lapsed unused', async () => {
      signer.mockRejectedValueOnce(new Error('timeout of 20000ms exceeded'));

      await expect(pay('purchase-0000000001')).rejects.toMatchObject({ reason: 'signing_failed' });

      const [row] = await rows();
      expect(row.status).toBe('signing');
      expect(await spentToday()).toBe('1');
      expect(arrived).toHaveLength(0);

      // The window is over and the chain, past it, never saw the nonce.
      await lapse(row.id);
      chain.time = () => new Date(Date.now() + CHAIN_SLACK_MS + 60_000);
      await pay('purchase-0000000002');

      expect(await rows()).toMatchObject([{ id: row.id, status: 'expired' }, { status: 'paid' }]);
      expect(await spentToday()).toBe('1');
    });
  });

  describe('the chain and the record disagree', () => {
    it('a refused payment past its window is not expired while the chain has not passed it', async () => {
      seller = () => REFUSED;
      await pay('purchase-0000000001');
      const [row] = await rows();
      expect(row.status).toBe('refused');

      // This server's clock is past the window. The node is a few blocks
      // behind: unused as far as it knows, and its clock still inside.
      await lapse(row.id);
      chain.time = () => new Date(Date.now() - 30_000);
      seller = () => OK;
      await pay('purchase-0000000002');

      expect(await rows()).toMatchObject([{ id: row.id, status: 'refused' }, { status: 'paid' }]);
      // Both count: the first may be on chain in a block not read yet.
      expect(await spentToday()).toBe('2');
    });

    it('it is paid as soon as the chain shows the nonce spent, and expired only past the margin', async () => {
      seller = () => REFUSED;
      await pay('purchase-0000000001');
      await pay('purchase-0000000002');
      const [late, never] = await rows();
      await lapse(late.id);
      await lapse(never.id);

      // Inside the margin: the one the seller put on chain late is paid, the other waits.
      chain.used.add(late.nonce);
      chain.time = () => new Date(Date.now() + 30_000);
      seller = () => OK;
      await pay('purchase-0000000003');
      expect(await rows()).toMatchObject([
        { id: late.id, status: 'paid' },
        { id: never.id, status: 'refused' },
        { status: 'paid' },
      ]);
      expect(await spentToday()).toBe('3');

      // Past the margin and still unused: it can never be used, and gives its room back.
      chain.time = () => new Date(Date.now() + CHAIN_SLACK_MS + 60_000);
      await pay('purchase-0000000004');
      expect((await rows()).map((r) => r.status)).toEqual(['paid', 'expired', 'paid', 'paid']);
      expect(await spentToday()).toBe('3');
    });

    it('a refused payment the chain cannot be asked about keeps its room past its window', async () => {
      price = 2_000_000n;
      seller = () => REFUSED;
      await pay('purchase-0000000001');
      const [row] = await rows();
      await lapse(row.id);
      (service as any).client = jest.fn(async () => {
        throw new Error('rpc down');
      });

      // 2 of the day's 3 are held by a payment nobody can rule out.
      await expect(pay('purchase-0000000002')).rejects.toMatchObject({
        reason: 'over_daily_limit',
      });
      expect(await rows()).toMatchObject([{ id: row.id, status: 'refused' }]);
    });
  });

  describe('between an attempt and its repeat', () => {
    it('the agent is revoked: the repeat signs nothing', async () => {
      seller = () => REFUSED;
      await pay('purchase-0000000001');
      expect(signer).toHaveBeenCalledTimes(1);

      await agents.revoke(ownerDid, agentId);

      await expect(pay('purchase-0000000001')).rejects.toBeInstanceOf(ConflictException);
      expect(signer).toHaveBeenCalledTimes(1);
      const agent = await prisma.walletAgent.findUniqueOrThrow({ where: { id: agentId } });
      expect(agent).toMatchObject({ status: 'revoked', apiPrivateKey: null });
    });

    it('the day runs out: the repeat keeps the room it took, a new payment gets none', async () => {
      seller = () => REFUSED;
      await pay('purchase-0000000001');
      seller = () => OK;
      await pay('purchase-0000000002');
      await pay('purchase-0000000003');
      expect(await spentToday()).toBe('3');

      const again = await pay('purchase-0000000001');

      expect(again.paid).toMatchObject({ amount: '1' });
      expect(await spentToday()).toBe('3');
      expect(await rows()).toHaveLength(3);
      await expect(pay('purchase-0000000004')).rejects.toMatchObject({
        reason: 'over_daily_limit',
      });
    });
  });
});
