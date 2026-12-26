/**
 * A send through the relayer that was left unfinished, for everything that is
 * not a tool call: an order, a wallet withdrawal, a treasury payout.
 *
 * A process that stops between "the claim is `sending`" and "the hash is
 * recorded" leaves a claim nobody came back for. `reconcileSends` asks the
 * chain what became of it. What is held here:
 *
 * - it cannot send: the chain it is given is three reads;
 * - a claim is `mined` only with the transaction that moved the money;
 * - what the chain does not settle goes to a person, once.
 *
 * Real Postgres. The chain is a table of what it would answer.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import {
  ChainReader,
  NEVER_SENT,
  Settlements,
  SubmitLine,
  X402_CLAIM_UNDECIDED,
} from '../src/adapters/crypto/x402/settlements';
import { X402SendsSweeper } from '../src/workers/x402-sends.sweeper';

const MINUTE = 60_000;
const RELAYER = '0x00000000000000000000000000000000000000aa';
const RAIL_WALLET = '0x1111111111111111111111111111111111111111';

jest.setTimeout(60_000);

describe('x402 sends left unfinished (orders, withdrawals, payouts)', () => {
  const prisma = new PrismaClient() as any;
  const settlements = new Settlements(prisma, new SubmitLine());
  const start = Date.now();
  const at = (minutes: number) => new Date(start + minutes * MINUTE);

  const hex = (bytes: number) => `0x${randomBytes(bytes).toString('hex')}`;

  /** What the chain says of each nonce. Unknown nonces are unspent with nothing landed. */
  let spent: Set<string>;
  let landed: Map<string, string>;
  let receipts: Map<string, { status: 'success' | 'reverted'; from: string }>;
  let asked: { exactUsed: string[]; landedTransfer: any[] };
  let failFor: Set<string>;
  const chain: ChainReader = {
    address: RELAYER,
    exactUsed: async (_payer, nonce) => {
      asked.exactUsed.push(nonce);
      if (failFor.has(nonce)) throw new Error('the node did not answer');
      return spent.has(nonce);
    },
    landedTransfer: async (a) => {
      asked.landedTransfer.push(a);
      return (landed.get(a.nonce) as `0x${string}`) ?? null;
    },
    receipt: async (hash) => {
      const receipt = receipts.get(hash);
      return receipt ? ({ ...receipt, gasUsed: 70_000n, effectiveGasPrice: 10n } as any) : null;
    },
  };

  beforeEach(async () => {
    spent = new Set();
    landed = new Map();
    receipts = new Map();
    failFor = new Set();
    asked = { exactUsed: [], landedTransfer: [] };
    await wipe();
  });
  afterAll(async () => {
    await wipe();
    await prisma.$disconnect();
  });

  async function wipe() {
    await prisma.operatorItem.deleteMany({ where: { kind: X402_CLAIM_UNDECIDED } });
    await prisma.x402Payment.deleteMany({});
    await prisma.cryptoTransfer.deleteMany({ where: { chain: 'BASE' } });
    await prisma.cryptoInvoice.deleteMany({ where: { invoiceId: { startsWith: 'sends-' } } });
    await prisma.wallet.deleteMany({ where: { ownerDid: { startsWith: 'did:sends:' } } });
  }

  let invoices = 0;
  /** An order's claim, with the invoice that says whom it pays. */
  async function orderClaim(over: Record<string, unknown> = {}) {
    const invoiceId = `sends-${randomUUID()}`;
    await prisma.cryptoInvoice.create({
      data: {
        invoiceId,
        chain: 'BASE',
        token: 'USDC',
        receiverAddress: RAIL_WALLET,
        receiverKey: RAIL_WALLET,
        baseAmountRaw: '20000',
        // Open invoices to one wallet never share an amount.
        amountRaw: String(20000 + invoices++),
        decimals: 6,
        expiresAt: at(60),
      },
    });
    return prisma.x402Payment.create({
      data: {
        orderId: randomUUID(),
        invoiceId,
        payer: hex(20),
        nonce: hex(32),
        valueRaw: '20000',
        validBefore: at(60),
        status: 'sending',
        ...over,
      },
    });
  }

  /** A withdrawal's claim, with the withdrawal as its request left it. */
  async function withdrawalClaim(withdrawalStatus: string, over: Record<string, unknown> = {}) {
    const address = hex(20);
    const wallet = await prisma.wallet.create({
      data: {
        ownerDid: `did:sends:${randomUUID()}`,
        subOrganizationId: randomUUID(),
        turnkeyWalletId: randomUUID(),
        address,
      },
    });
    const nonce = hex(32);
    const validBefore = (over.validBefore as Date) ?? at(60);
    const withdrawal = await prisma.walletWithdrawal.create({
      data: {
        walletId: wallet.id,
        to: '0x2222222222222222222222222222222222222222',
        valueRaw: '5000000',
        nonce,
        validAfter: at(-1),
        validBefore,
        request: '{}',
        status: withdrawalStatus,
      },
    });
    const claim = await prisma.x402Payment.create({
      data: {
        withdrawalId: withdrawal.id,
        payer: address,
        nonce,
        valueRaw: '5000000',
        validBefore,
        status: 'sending',
        ...over,
      },
    });
    return { claim, withdrawal };
  }

  const claimNow = (id: string) => prisma.x402Payment.findUnique({ where: { id } });
  const withdrawalNow = (id: string) => prisma.walletWithdrawal.findUnique({ where: { id } });
  const items = () =>
    prisma.operatorItem.findMany({
      where: { kind: X402_CLAIM_UNDECIDED },
      orderBy: { createdAt: 'asc' },
    });

  it('is given a chain it can read and cannot send through', () => {
    expect(Object.keys(chain).sort()).toEqual([
      'address',
      'exactUsed',
      'landedTransfer',
      'receipt',
    ]);
  });

  it('leaves a claim alone while its send may still be running', async () => {
    const claim = await orderClaim();
    spent.add(claim.nonce);
    landed.set(claim.nonce, hex(32));

    // Half a minute after the claim: inside the lease of a live send.
    expect(await settlements.reconcileSends(chain, at(0.5))).toEqual({
      settled: 0,
      dead: 0,
      undecided: 0,
    });
    expect(asked.exactUsed).toHaveLength(0);
    expect((await claimNow(claim.id)).status).toBe('sending');
  });

  it('does not touch the claims of tool calls', async () => {
    const call = await prisma.x402Payment.create({
      data: {
        mcpServerId: randomUUID(),
        callKey: `k-${randomUUID()}`,
        fingerprint: 'f'.repeat(64),
        payer: hex(20),
        nonce: hex(32),
        valueRaw: '20000',
        validBefore: at(60),
        status: 'sending',
      },
    });
    spent.add(call.nonce);

    await settlements.reconcileSends(chain, at(5));

    expect(asked.exactUsed).toHaveLength(0);
    expect((await claimNow(call.id)).status).toBe('sending');
  });

  it('records as paid a send that reached the chain, under the transaction that paid it', async () => {
    const claim = await orderClaim();
    const hash = hex(32);
    spent.add(claim.nonce);
    landed.set(claim.nonce, hash);
    receipts.set(hash, { status: 'success', from: RELAYER });

    expect(await settlements.reconcileSends(chain, at(2))).toMatchObject({ settled: 1 });

    expect(await claimNow(claim.id)).toMatchObject({
      status: 'mined',
      txHash: hash,
      settledRaw: '20000',
      error: null,
      // The relayer's own transaction: its fee counts against the day.
      feeWei: '700000',
    });
    // Looked for as signed: this payer, the invoice's wallet, this amount, this nonce.
    expect(asked.landedTransfer[0]).toEqual({
      from: claim.payer,
      to: RAIL_WALLET,
      value: 20000n,
      nonce: claim.nonce,
    });
    expect(await items()).toHaveLength(0);
  });

  it('charges the relayer no fee for a transaction somebody else sent', async () => {
    const claim = await orderClaim({ status: 'failed', error: 'timeout', feeWei: '123' });
    const hash = hex(32);
    spent.add(claim.nonce);
    landed.set(claim.nonce, hash);
    receipts.set(hash, { status: 'success', from: hex(20) });

    await settlements.reconcileSends(chain, at(2));

    expect(await claimNow(claim.id)).toMatchObject({
      status: 'mined',
      txHash: hash,
      feeWei: '123',
    });
  });

  it('never calls a claim paid on a spent nonce alone, and asks a person once', async () => {
    const claim = await orderClaim();
    // Spent, and no transfer under it: cancelled by the payer, or out of the search's reach.
    spent.add(claim.nonce);

    // Young: the node may only be behind. Nothing is decided and nobody is asked.
    expect(await settlements.reconcileSends(chain, at(2))).toMatchObject({
      settled: 0,
      undecided: 0,
    });
    expect((await claimNow(claim.id)).status).toBe('sending');
    expect(await items()).toHaveLength(0);

    expect(await settlements.reconcileSends(chain, at(11))).toMatchObject({
      settled: 0,
      undecided: 1,
    });
    expect(await settlements.reconcileSends(chain, at(12))).toMatchObject({ undecided: 0 });

    const now = await claimNow(claim.id);
    expect(now.status).not.toBe('mined');
    expect(now.settledRaw).toBeNull();
    const told = await items();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ status: 'open', orderId: claim.orderId });
    expect(told[0].detail).toMatchObject({
      reason: 'spent_without_transfer',
      claimId: claim.id,
      nonce: claim.nonce,
    });

    // The node shows the transfer after all: the claim is settled from it.
    landed.set(claim.nonce, hex(32));
    expect(await settlements.reconcileSends(chain, at(13))).toMatchObject({ settled: 1 });
    expect((await claimNow(claim.id)).status).toBe('mined');
  });

  it('keeps a claim whose transaction may still land, and passes the turn on', async () => {
    const claim = await orderClaim();

    expect(await settlements.reconcileSends(chain, at(2))).toEqual({
      settled: 0,
      dead: 0,
      undecided: 0,
    });
    expect(await claimNow(claim.id)).toMatchObject({ status: 'failed', txHash: null });

    // It did go out: the next look finds it.
    const hash = hex(32);
    spent.add(claim.nonce);
    landed.set(claim.nonce, hash);
    expect(await settlements.reconcileSends(chain, at(4))).toMatchObject({ settled: 1 });
    expect(await claimNow(claim.id)).toMatchObject({ status: 'mined', txHash: hash });
  });

  it('closes a claim nothing was sent for once its authorization has lapsed, and looks no more', async () => {
    const claim = await orderClaim({ validBefore: at(3) });

    // Lapsed by the clock here but perhaps not yet by the chain's.
    await settlements.reconcileSends(chain, at(4));
    expect((await claimNow(claim.id)).error).not.toBe(NEVER_SENT);

    expect(await settlements.reconcileSends(chain, at(8))).toMatchObject({ dead: 1, settled: 0 });
    expect(await claimNow(claim.id)).toMatchObject({ status: 'failed', error: NEVER_SENT });

    const looks = asked.exactUsed.length;
    expect(await settlements.reconcileSends(chain, at(10))).toMatchObject({ dead: 0 });
    expect(asked.exactUsed).toHaveLength(looks);
    expect(await items()).toHaveLength(0);
  });

  it('tells the owner of a withdrawal what the chain says, whatever the request was told', async () => {
    // The request timed out and wrote `failed`; the transfer landed.
    const paid = await withdrawalClaim('failed', { status: 'failed', error: 'timeout' });
    const hash = hex(32);
    spent.add(paid.claim.nonce);
    landed.set(paid.claim.nonce, hash);
    // The process stopped mid-send and nothing went out.
    const lost = await withdrawalClaim('signing', { validBefore: at(3) });

    expect(await settlements.reconcileSends(chain, at(8))).toMatchObject({ settled: 1, dead: 1 });

    expect(await withdrawalNow(paid.withdrawal.id)).toMatchObject({
      status: 'mined',
      txHash: hash,
      error: null,
    });
    expect(asked.landedTransfer[0]).toMatchObject({
      to: '0x2222222222222222222222222222222222222222',
      value: 5000000n,
    });
    expect(await withdrawalNow(lost.withdrawal.id)).toMatchObject({
      status: 'failed',
      error: NEVER_SENT,
    });
  });

  it('finishes a recorded transaction by its receipt', async () => {
    const mined = await orderClaim({ status: 'submitted', txHash: hex(32) });
    const reverted = await withdrawalClaim('submitted', { status: 'submitted', txHash: hex(32) });
    const pending = await orderClaim({ status: 'submitted', txHash: hex(32) });
    receipts.set(mined.txHash, { status: 'success', from: RELAYER });
    receipts.set(reverted.claim.txHash, { status: 'reverted', from: RELAYER });

    expect(await settlements.reconcileSends(chain, at(2))).toMatchObject({ settled: 1 });

    expect((await claimNow(mined.id)).status).toBe('mined');
    expect((await claimNow(reverted.claim.id)).status).toBe('reverted');
    expect((await withdrawalNow(reverted.withdrawal.id)).status).toBe('reverted');
    expect((await claimNow(pending.id)).status).toBe('submitted');
    // A receipt settles these; the nonce was not needed.
    expect(asked.exactUsed).toHaveLength(0);
  });

  it('goes on to the next claim when the chain does not answer for one', async () => {
    const silent = await orderClaim();
    const answered = await orderClaim();
    failFor.add(silent.nonce);
    spent.add(answered.nonce);
    landed.set(answered.nonce, hex(32));

    expect(await settlements.reconcileSends(chain, at(2))).toMatchObject({ settled: 1 });

    expect((await claimNow(silent.id)).status).toBe('sending');
    expect((await claimNow(answered.id)).status).toBe('mined');
  });

  describe('an order paid on chain with no transfer in the books', () => {
    const transferRow = (txHash: string) =>
      prisma.cryptoTransfer.create({
        data: {
          chain: 'BASE',
          txHash,
          token: 'USDC',
          toAddress: RAIL_WALLET,
          amountRaw: '20000',
          decimals: 6,
          source: 'watcher',
          status: 'unmatched',
        },
      });

    it('is handed to a person after half an hour, once', async () => {
      const claim = await orderClaim({ status: 'mined', txHash: hex(32), settledRaw: '20000' });

      // The watcher has had ten minutes: not yet a question for anybody.
      expect(await settlements.reconcileSends(chain, at(10))).toMatchObject({ undecided: 0 });
      expect(await settlements.reconcileSends(chain, at(31))).toMatchObject({ undecided: 1 });
      expect(await settlements.reconcileSends(chain, at(32))).toMatchObject({ undecided: 0 });

      const told = await items();
      expect(told).toHaveLength(1);
      expect(told[0]).toMatchObject({ orderId: claim.orderId, status: 'open' });
      expect(told[0].detail).toMatchObject({
        reason: 'no_transfer_row',
        txHash: claim.txHash,
        invoiceId: claim.invoiceId,
      });
      // Nothing was changed on the claim: it is a question, not a decision.
      expect((await claimNow(claim.id)).status).toBe('mined');
    });

    it('is nobody’s question when the watcher recorded the transfer, matched or not', async () => {
      const claim = await orderClaim({ status: 'mined', txHash: hex(32), settledRaw: '20000' });
      await transferRow(claim.txHash.toUpperCase().replace('0X', '0x'));

      expect(await settlements.reconcileSends(chain, at(31))).toMatchObject({ undecided: 0 });
      expect(await items()).toHaveLength(0);
    });

    it('is not asked of a treasury payout or a withdrawal, which pay nobody’s invoice', async () => {
      await prisma.x402Payment.create({
        data: {
          orderId: randomUUID(),
          invoiceId: `treasury:${randomUUID()}:1`,
          payer: hex(20),
          nonce: hex(32),
          valueRaw: '20000',
          validBefore: at(60),
          status: 'mined',
          txHash: hex(32),
        },
      });
      await withdrawalClaim('mined', { status: 'mined', txHash: hex(32) });

      expect(await settlements.reconcileSends(chain, at(31))).toMatchObject({ undecided: 0 });
      expect(await items()).toHaveLength(0);
    });
  });
});

describe('X402SendsSweeper', () => {
  const lock: any = { runWithLock: jest.fn((_k: string, _t: number, fn: () => unknown) => fn()) };
  const build = (settlements: any) => {
    const sweeper = new X402SendsSweeper({} as any, lock);
    (sweeper as any).settlements = settlements;
    jest.spyOn((sweeper as any).logger, 'warn').mockImplementation(() => undefined);
    jest.spyOn((sweeper as any).logger, 'error').mockImplementation(() => undefined);
    return sweeper;
  };

  it('does nothing until the rail has a relayer: nothing can have been sent', async () => {
    const reconcileSends = jest.fn();
    await build({ relayer: async () => null, reconcileSends }).sweep();
    expect(reconcileSends).not.toHaveBeenCalled();
  });

  it('reconciles under the lock, one instance per tick', async () => {
    const relayer = { address: RELAYER };
    const reconcileSends = jest.fn(async () => ({ settled: 1, dead: 0, undecided: 0 }));
    await build({ relayer: async () => relayer, reconcileSends }).sweep();
    expect(lock.runWithLock).toHaveBeenCalledWith('x402-sends-sweep', 60_000, expect.any(Function));
    expect(reconcileSends).toHaveBeenCalledWith(relayer);
  });

  it('survives a sweep that fails, for the next tick to try again', async () => {
    const sweeper = build({
      relayer: async () => {
        throw new Error('database away');
      },
      reconcileSends: jest.fn(),
    });
    await expect(sweeper.sweep()).resolves.toBeUndefined();
  });
});
