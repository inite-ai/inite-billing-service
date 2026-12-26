/**
 * What the crypto rail did, in the places no other suite looked, written down
 * before `crypto.adapter.ts`, `x402/relayer.ts` and `x402/settlements.ts` were
 * each split into a class and its parts:
 *
 * - an indexer's report that cannot be read is refused before anything is
 *   recorded, and a snapshot whose amount cannot be read pays nothing;
 * - the `upto` checks refuse a spent Permit2 nonce and a payer who does not
 *   hold the maximum, and a spent nonce is read from the Permit2 bitmap;
 * - the reconcile of unfinished sends finds whom a treasury payout pays from
 *   its payout row, leaves a claim another process settled meanwhile, and
 *   still answers when the look for payments without a transfer fails.
 *
 * The first two are mocks. The third is real Postgres, as
 * `x402-sends-reconcile.spec.ts` is.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { CryptoAdapter } from '../src/adapters/crypto/crypto.adapter';
import { Relayer } from '../src/adapters/crypto/x402/relayer';
import {
  ChainReader,
  NEVER_SENT,
  Settlements,
  SubmitLine,
  X402_CLAIM_UNDECIDED,
} from '../src/adapters/crypto/x402/settlements';
import { PERMIT2_ADDRESS, UptoPayment } from '../src/adapters/crypto/x402/upto';

jest.setTimeout(60_000);

describe('crypto adapter: what it refuses to read', () => {
  const build = (intent: any = null) => {
    const prisma: any = {
      paymentIntent: { findFirst: jest.fn().mockResolvedValue(intent), update: jest.fn() },
    };
    const adapter = new CryptoAdapter(prisma);
    const ledger = { findByInvoiceId: jest.fn().mockResolvedValue(null), ingest: jest.fn() };
    (adapter as any).ledger = ledger;
    return { adapter, ledger };
  };

  const report = {
    chain: 'TRON',
    txHash: 'tx-1',
    to: 'TNXoiAJ3dct8Fjg4M9fkLFh9S2v9TXc32G',
    token: 'usdt',
    amount: '10000137',
    confirmations: 19,
  };

  it.each([
    ['no payload', undefined],
    ['an unknown chain', { ...report, chain: 'DOGE' }],
    ['no transaction', { ...report, txHash: '' }],
    ['no receiver', { ...report, to: undefined }],
    ['no token', { ...report, token: undefined }],
  ])('a report with %s is refused and nothing is recorded', async (_what, payload) => {
    const { adapter, ledger } = build();
    const refused = adapter.handleWebhook(payload);
    await expect(refused).rejects.toBeInstanceOf(BadRequestException);
    await expect(refused).rejects.toThrow(
      'Invalid crypto webhook: chain, txHash, to and token are required',
    );
    expect(ledger.ingest).not.toHaveBeenCalled();
  });

  it('a report of a token the chain does not take, or of an unreadable amount, is refused', async () => {
    const { adapter, ledger } = build();
    await expect(adapter.handleWebhook({ ...report, token: 'DAI' })).rejects.toThrow(
      'Invalid crypto webhook: DAI is not accepted on TRON',
    );
    await expect(adapter.handleWebhook({ ...report, amount: 'ten' })).rejects.toThrow(
      'Invalid crypto webhook: unreadable amount',
    );
    expect(ledger.ingest).not.toHaveBeenCalled();
  });

  it('a readable report reaches the ledger as a transfer, with the depth it was seen at', async () => {
    const { adapter, ledger } = build();
    ledger.ingest.mockResolvedValue({
      transfer: {
        id: 't-1',
        chain: 'TRON',
        txHash: 'tx-1',
        fromAddress: null,
        toAddress: report.to,
        token: 'USDT',
        amountRaw: '10000137',
        confirmations: 19,
        isFinal: true,
        invoiceId: null,
        resolvedBy: null,
      },
      invoice: null,
    });

    const event = await adapter.handleWebhook(report);

    expect(ledger.ingest).toHaveBeenCalledWith(
      {
        chain: 'TRON',
        txHash: 'tx-1',
        token: 'USDT',
        from: null,
        to: report.to,
        amountRaw: '10000137',
        decimals: 6,
        confirmations: 19,
        isFinal: true,
        memo: null,
      },
      'webhook',
    );
    expect(event).toMatchObject({
      webhookId: 'crypto_TRON_tx-1_unmatched',
      eventType: 'crypto.transfer.unmatched',
      entityId: 't-1',
    });
  });

  it('a snapshot whose amount cannot be read pays nothing', async () => {
    const { adapter } = build({
      id: 'pi-1',
      status: 'created',
      snapshot: {
        chain: 'TRON',
        token: 'USDT',
        receiverAddress: report.to,
        onChainAmount: 'not a number',
        decimals: 6,
        observedTransfer: {
          chain: 'TRON',
          txHash: 'tx-1',
          to: report.to,
          token: 'USDT',
          amount: '10000137',
          confirmations: 19,
          isFinal: true,
        },
      },
    });

    expect(await adapter.getIntentStatus('crypto_TRON_1_ab')).toEqual({
      status: 'created',
      metadata: { chain: 'TRON', reason: 'unparseable_amount', txHash: 'tx-1' },
    });
  });
});

describe('relayer: the checks of an upto payment', () => {
  const PAYER = '0x00000000000000000000000000000000000000b1' as const;
  const payment: UptoPayment = {
    network: 'eip155:8453',
    from: PAYER,
    token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    max: 1_000_000n,
    spender: '0x00000000000000000000000000000000000000c1',
    // Word 1 of the bitmap, bit 3.
    nonce: 259n,
    deadline: 2_000_000_000n,
    to: '0x00000000000000000000000000000000000000d1',
    facilitator: '0x00000000000000000000000000000000000000e1',
    validAfter: 0n,
    signature: '0x01',
  };

  /** A node that answers each read from a table, and counts the calls it would run. */
  const node = (reads: { nonceBitmap?: bigint; allowance?: bigint; balanceOf?: bigint }) => {
    const asked: any[] = [];
    const client: any = {
      verifyTypedData: jest.fn(async () => true),
      readContract: jest.fn(async (call: any) => {
        asked.push(call);
        return (reads as any)[call.functionName];
      }),
      call: jest.fn(async () => ({})),
    };
    const signer: any = { address: '0x00000000000000000000000000000000000000aa' };
    return { relayer: new Relayer(signer, client), client, asked };
  };

  it('refuses a signature the payer did not make, before any read', async () => {
    const { relayer, client } = node({});
    client.verifyTypedData.mockRejectedValue(new Error('the node did not answer'));
    await expect(relayer.verifyUpto(payment)).rejects.toMatchObject({
      reason: 'invalid_permit2_signature',
    });
    expect(client.readContract).not.toHaveBeenCalled();
  });

  it('refuses a Permit2 nonce that is spent, read from its word and bit', async () => {
    const { relayer, client, asked } = node({ nonceBitmap: 0b1000n });
    await expect(relayer.verifyUpto(payment)).rejects.toMatchObject({
      reason: 'authorization_used',
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      address: PERMIT2_ADDRESS,
      functionName: 'nonceBitmap',
      args: [PAYER, 1n],
    });
    expect(client.call).not.toHaveBeenCalled();
  });

  it('refuses a payer who has not let Permit2 spend the maximum and sent no permit', async () => {
    const { relayer, client } = node({ nonceBitmap: 0n, allowance: 999_999n });
    await expect(relayer.verifyUpto(payment)).rejects.toMatchObject({
      reason: 'permit2_allowance_required',
    });
    expect(client.call).not.toHaveBeenCalled();
  });

  it('refuses a payer who does not hold the maximum, without simulating', async () => {
    const { relayer, client, asked } = node({
      nonceBitmap: 0n,
      allowance: 1_000_000n,
      balanceOf: 999_999n,
    });
    await expect(relayer.verifyUpto(payment)).rejects.toMatchObject({
      reason: 'insufficient_funds',
    });
    expect(asked.map((call) => call.functionName)).toEqual([
      'nonceBitmap',
      'allowance',
      'balanceOf',
    ]);
    expect(client.call).not.toHaveBeenCalled();
  });

  it('passes a good payment after simulating the settlement for the whole maximum', async () => {
    const { relayer, client, asked } = node({
      nonceBitmap: 0b0111n,
      allowance: 1_000_000n,
      balanceOf: 1_000_000n,
    });
    await expect(relayer.verifyUpto(payment)).resolves.toBeUndefined();
    // No permit came with it, so the allowance is not read a second time.
    expect(asked.map((call) => call.functionName)).toEqual([
      'nonceBitmap',
      'allowance',
      'balanceOf',
    ]);
    expect(client.call).toHaveBeenCalledTimes(1);
    expect(client.call.mock.calls[0][0]).toMatchObject({
      account: '0x00000000000000000000000000000000000000aa',
    });
  });

  it('a simulation the chain refuses is a refusal of the payment', async () => {
    const { relayer, client } = node({
      nonceBitmap: 0n,
      allowance: 1_000_000n,
      balanceOf: 1_000_000n,
    });
    client.call.mockRejectedValue({ shortMessage: 'blacklisted' });
    await expect(relayer.verifyUpto(payment)).rejects.toMatchObject({
      reason: 'settlement_would_fail',
      message: 'The payment would be refused on chain: blacklisted',
    });
  });

  it('reads whether an upto nonce is spent from the Permit2 bitmap', async () => {
    const spent = node({ nonceBitmap: 0b1000n });
    expect(await spent.relayer.uptoUsed(PAYER, 259n)).toBe(true);
    expect(spent.asked[0]).toMatchObject({
      address: PERMIT2_ADDRESS,
      functionName: 'nonceBitmap',
      args: [PAYER, 1n],
    });
    const unspent = node({ nonceBitmap: 0b0111n });
    expect(await unspent.relayer.uptoUsed(PAYER, 259n)).toBe(false);
  });

  it('refuses to settle for more than the signed maximum, before any read', async () => {
    const { relayer, client } = node({});
    await expect(relayer.sendUpto(payment, 1_000_001n, 0n)).rejects.toMatchObject({
      reason: 'invalid_upto_evm_payload_settlement_exceeds_amount',
    });
    expect(client.readContract).not.toHaveBeenCalled();
  });
});

describe('x402 sends left unfinished: the corners of the reconcile', () => {
  const MINUTE = 60_000;
  const RELAYER = '0x00000000000000000000000000000000000000aa';
  const prisma = new PrismaClient() as any;
  const settlements = new Settlements(prisma, new SubmitLine());
  const start = Date.now();
  const at = (minutes: number) => new Date(start + minutes * MINUTE);
  const hex = (bytes: number) => `0x${randomBytes(bytes).toString('hex')}`;

  let spent: Set<string>;
  let landed: Map<string, string>;
  let asked: any[];
  let onUsed: ((nonce: string) => Promise<void>) | undefined;
  const chain: ChainReader = {
    address: RELAYER,
    exactUsed: async (_payer, nonce) => {
      await onUsed?.(nonce);
      return spent.has(nonce);
    },
    landedTransfer: async (a) => {
      asked.push(a);
      return (landed.get(a.nonce) as `0x${string}`) ?? null;
    },
    // No receipt: the fee of a transaction that was not the relayer's is not known.
    receipt: async () => null,
  };

  const treasuries: string[] = [];
  async function wipe() {
    await prisma.operatorItem.deleteMany({ where: { kind: X402_CLAIM_UNDECIDED } });
    await prisma.x402Payment.deleteMany({});
    await prisma.treasuryPayout.deleteMany({ where: { treasuryId: { in: treasuries } } });
    await prisma.treasury.deleteMany({ where: { id: { in: treasuries } } });
    treasuries.length = 0;
  }
  beforeEach(async () => {
    spent = new Set();
    landed = new Map();
    asked = [];
    onUsed = undefined;
    await wipe();
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await wipe();
    await prisma.$disconnect();
  });

  const claimNow = (id: string) => prisma.x402Payment.findUnique({ where: { id } });

  /** A treasury payout's claim: `treasury:<payout>:<attempt>` where an order's names its invoice. */
  async function payoutClaim(invoiceId?: string) {
    const treasury = await prisma.treasury.create({
      data: {
        subOrganizationId: `parts-${randomUUID()}`,
        address: hex(20),
        turnkeyUserId: randomUUID(),
        signerPublicKey: 'pub',
        signerPrivateKey: 'sealed',
        perTransfer: '100',
        dailyLimit: '1000',
        retiredAt: new Date(),
      },
    });
    treasuries.push(treasury.id);
    const payout = await prisma.treasuryPayout.create({
      data: {
        treasuryId: treasury.id,
        orderId: randomUUID(),
        to: '0x3333333333333333333333333333333333333333',
        valueRaw: '5000000',
      },
    });
    const claim = await prisma.x402Payment.create({
      data: {
        orderId: payout.orderId,
        invoiceId: invoiceId ?? `treasury:${payout.id}:1`,
        payer: treasury.address,
        nonce: hex(32),
        valueRaw: '5000000',
        validBefore: at(60),
        status: 'failed',
        error: 'the node did not answer',
      },
    });
    return { claim, payout };
  }

  it('finds whom a treasury payout pays from its payout row', async () => {
    const { claim, payout } = await payoutClaim();
    const hash = hex(32);
    spent.add(claim.nonce);
    landed.set(claim.nonce, hash);

    expect(await settlements.reconcileSends(chain, at(2))).toEqual({
      settled: 1,
      dead: 0,
      undecided: 0,
    });
    expect(asked).toEqual([
      { from: claim.payer, to: payout.to, value: 5_000_000n, nonce: claim.nonce },
    ]);
    expect(await claimNow(claim.id)).toMatchObject({
      status: 'mined',
      txHash: hash,
      settledRaw: '5000000',
      error: null,
      feeWei: null,
    });
  });

  it('a payout claim that names no payout has no payee: a person is asked, after ten minutes', async () => {
    const { claim } = await payoutClaim('treasury:not-a-payout:1');
    spent.add(claim.nonce);

    expect(await settlements.reconcileSends(chain, at(2))).toMatchObject({ undecided: 0 });
    expect(await settlements.reconcileSends(chain, at(11))).toMatchObject({ undecided: 1 });
    expect(asked).toHaveLength(0);
    const [item] = await prisma.operatorItem.findMany({ where: { kind: X402_CLAIM_UNDECIDED } });
    expect(item.detail).toMatchObject({ reason: 'no_payee', claimId: claim.id });
    expect((await claimNow(claim.id)).status).toBe('failed');
  });

  it('leaves a claim another process settled while the chain was being read', async () => {
    const { claim } = await payoutClaim();
    spent.add(claim.nonce);
    landed.set(claim.nonce, hex(32));
    onUsed = async () => {
      await prisma.x402Payment.update({
        where: { id: claim.id },
        data: { status: 'mined', txHash: '0xother' },
      });
    };

    expect(await settlements.reconcileSends(chain, at(2))).toMatchObject({ settled: 0 });
    expect(await claimNow(claim.id)).toMatchObject({ status: 'mined', txHash: '0xother' });
  });

  it('leaves a lapsed claim another process changed while the chain was being read', async () => {
    const { claim } = await payoutClaim();
    await prisma.x402Payment.update({ where: { id: claim.id }, data: { validBefore: at(-10) } });
    onUsed = async () => {
      await prisma.x402Payment.update({ where: { id: claim.id }, data: { status: 'submitted' } });
    };

    expect(await settlements.reconcileSends(chain, at(2))).toMatchObject({ dead: 0 });
    const now = await claimNow(claim.id);
    expect(now.status).toBe('submitted');
    expect(now.error).not.toBe(NEVER_SENT);
  });

  it('still answers for the claims when the look for payments without a transfer fails', async () => {
    const { claim } = await payoutClaim();
    spent.add(claim.nonce);
    landed.set(claim.nonce, hex(32));
    const warn = jest
      .spyOn((settlements as any).logger, 'warn')
      .mockImplementation(() => undefined);
    const real = prisma.x402Payment.findMany.bind(prisma.x402Payment);
    let reads = 0;
    jest.spyOn(prisma.x402Payment, 'findMany').mockImplementation((args: any) => {
      // The first read is the claims to reconcile; the second is the look for missing transfers.
      if (++reads === 2) return Promise.reject(new Error('offline'));
      return real(args);
    });

    expect(await settlements.reconcileSends(chain, at(2))).toEqual({
      settled: 1,
      dead: 0,
      undecided: 0,
    });
    expect(warn).toHaveBeenCalledWith(
      'Could not look for x402 payments without a transfer: offline',
    );
  });
});
