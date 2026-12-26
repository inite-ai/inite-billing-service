import { Logger } from '@nestjs/common';
import type { X402Payment } from '@prisma/client';
import { PrismaService } from '../../../common/services/prisma.service';
import { loadCryptoSettings } from '../crypto-config';
import { DecodedPayment, X402_CHAIN } from './protocol';
import { Relayer, baseClient } from './relayer';
import { relayerSigner } from './signer';
import { RelayerKeys } from './relayer-key';
import { ChainReader, SendsReconciled, SettlementReconcile } from './settlement-reconcile';
import {
  DAY_MS,
  SENDING_LEASE_MS,
  SEND_TIMEOUT_MS,
  SettlementSends,
  SubmitLine,
  SubmitTiming,
  TURN_WAIT_MS,
  spentSince,
} from './settlement-sends';

export {
  ClaimNotSendable,
  SENDING_LEASE_MS,
  SEND_TIMEOUT_MS,
  SendTimedOut,
  SubmitLine,
  TURN_WAIT_MS,
} from './settlement-sends';
export type { SubmitTiming } from './settlement-sends';
export {
  NEVER_SENT,
  NO_TRANSFER_AFTER_MS,
  UNDECIDED_AFTER_MS,
  X402_CLAIM_UNDECIDED,
} from './settlement-reconcile';
export type { ChainReader, SendsReconciled, UndecidedReason } from './settlement-reconcile';

/** How long to wait for the transaction to land before answering. Base makes a block every 2 s. */
export const RECEIPT_WAIT_MS = 20_000;

/** What an authorization is for: an x402 payment of an order or of one MCP tool call, or a wallet withdrawal. */
export type SettlementPurpose =
  | { orderId: string; invoiceId: string }
  | { withdrawalId: string }
  | { mcpServerId: string; callKey: string; fingerprint: string };

export type Claim =
  | { claimed: true; row: X402Payment }
  /** Someone already took this authorization on — a retry, a replay. */
  | { claimed: false; existing: X402Payment | null };

/** Every `Settlements` of the process stands in this one line. */
const PROCESS_LINE = new SubmitLine();

/**
 * Putting EIP-3009 USDC authorizations on chain through the relayer — for
 * x402 payments and for withdrawals from INITE wallets alike.
 *
 * Every authorization is claimed once by (payer, nonce) before anything is
 * sent; transactions go out one at a time, the claim that is `sending` being
 * the one whose turn it is; their fees come out of one daily budget. A
 * refusal before sending releases the claim; anything that might have reached
 * the network keeps it, so one authorization is never sent twice.
 *
 * The claim and its confirmation are here. Sending in turn is
 * `settlement-sends.ts`, and bringing unfinished claims to what the chain
 * says is `settlement-reconcile.ts`: both are built here, share this logger
 * and are reached only through this class.
 */
export class Settlements {
  private readonly logger = new Logger(Settlements.name);
  private readonly keys: RelayerKeys;
  private readonly timing: SubmitTiming;
  private readonly sends: SettlementSends;
  private readonly reconcile: SettlementReconcile;

  constructor(
    private readonly prisma: PrismaService,
    private readonly line: SubmitLine = PROCESS_LINE,
    /** Only tests pass these: they stand for two processes, and do not wait a minute. */
    timing: Partial<SubmitTiming> = {},
  ) {
    this.keys = new RelayerKeys(prisma);
    this.timing = {
      turnWaitMs: TURN_WAIT_MS,
      sendTimeoutMs: SEND_TIMEOUT_MS,
      leaseMs: SENDING_LEASE_MS,
      ...timing,
    };
    this.sends = new SettlementSends(prisma, line, this.timing, this.logger, (claimId) =>
      this.release(claimId),
    );
    this.reconcile = new SettlementReconcile(prisma, this.logger, this.timing, (...args) =>
      this.confirm(...args),
    );
  }

  /**
   * The relayer, from the rail's settings and billing's own Turnkey key —
   * null until the admin has filled in Turnkey.
   */
  async relayer(): Promise<Relayer | null> {
    const settings = await loadCryptoSettings(this.prisma);
    if (!settings?.isActive) return null;
    const signer = relayerSigner(settings.x402, await this.keys.current());
    return signer ? new Relayer(signer, baseClient(settings.rpcUrls[X402_CHAIN])) : null;
  }

  async claim(payment: DecodedPayment, purpose: SettlementPurpose): Promise<Claim> {
    const a = payment.authorization;
    return this.claimAuthorization(
      { payer: a.from, nonce: a.nonce, valueRaw: a.value.toString(), validBefore: a.validBefore },
      purpose,
    );
  }

  /**
   * Claim an authorization of any scheme by what makes it single-use: its
   * payer and nonce. `valueRaw` is what it authorizes, the most it can move.
   */
  async claimAuthorization(
    a: { payer: string; nonce: string; valueRaw: string; validBefore: bigint },
    purpose: SettlementPurpose,
  ): Promise<Claim> {
    const payer = a.payer.toLowerCase();
    try {
      const row = await this.prisma.x402Payment.create({
        data: {
          ...purpose,
          payer,
          nonce: a.nonce,
          valueRaw: a.valueRaw,
          validBefore: new Date(Number(a.validBefore) * 1000),
        },
      });
      return { claimed: true, row };
    } catch (error: any) {
      if (error?.code !== 'P2002') throw error;
      const existing = await this.prisma.x402Payment.findUnique({
        where: { payer_nonce: { payer, nonce: a.nonce } },
      });
      return { claimed: false, existing };
    }
  }

  /** The claim on this authorization, if billing took it on. */
  find(payment: DecodedPayment): Promise<X402Payment | null> {
    return this.prisma.x402Payment.findUnique({
      where: {
        payer_nonce: {
          payer: payment.authorization.from.toLowerCase(),
          nonce: payment.authorization.nonce,
        },
      },
    });
  }

  /**
   * A claim whose payment turned out to owe nothing: an `upto` call that used
   * nothing. No transaction; the authorization expires unused.
   */
  async settleNothing(claimId: string): Promise<void> {
    await this.prisma.x402Payment.update({
      where: { id: claimId },
      data: { status: 'zero', settledRaw: '0' },
    });
  }

  /** The payment taken for one MCP tool call, by the caller's key for it. */
  findCall(mcpServerId: string, callKey: string): Promise<X402Payment | null> {
    return this.prisma.x402Payment.findUnique({
      where: { mcpServerId_callKey: { mcpServerId, callKey } },
    });
  }

  /**
   * Give up a claim nothing was sent for: the thing it was to pay for did not
   * happen. Only a claim still `claimed` goes; one that reached the relayer stays.
   */
  async release(claimId: string): Promise<void> {
    await this.prisma.x402Payment.deleteMany({ where: { id: claimId, status: 'claimed' } });
  }

  /**
   * Send a claimed authorization. An {@link X402Error} means nothing was sent
   * and the claim is released; any other error leaves the claim `failed`.
   */
  async submit(relayer: Relayer, payment: DecodedPayment, claimId: string): Promise<`0x${string}`> {
    return this.submitWith(claimId, payment.authorization.value, (spent) =>
      relayer.send(payment, spent),
    );
  }

  /**
   * The same for any scheme: `send` puts the claimed authorization on chain
   * for `amount`, given what the relayer has spent on fees today. The turn,
   * the send and its record are in `settlement-sends.ts`.
   */
  async submitWith(
    claimId: string,
    amount: bigint,
    send: (spentToday: bigint) => Promise<{ hash: `0x${string}`; maxCostWei: bigint }>,
  ): Promise<`0x${string}`> {
    return this.sends.submitWith(claimId, amount, send);
  }

  /**
   * Wait for the transaction and record what it cost. True mined, false
   * reverted, null still pending after the wait.
   */
  async confirm(
    relayer: Pick<Relayer, 'receipt'>,
    hash: `0x${string}`,
    claimId: string,
    waitMs = RECEIPT_WAIT_MS,
  ): Promise<boolean | null> {
    const receipt = await relayer.receipt(hash, waitMs);
    if (!receipt) return null;
    const ok = receipt.status === 'success';
    await this.prisma.x402Payment.update({
      where: { id: claimId },
      data: {
        status: ok ? 'mined' : 'reverted',
        feeWei: (receipt.gasUsed * receipt.effectiveGasPrice).toString(),
      },
    });
    return ok;
  }

  /**
   * The claimed authorization is on chain in a transaction that was not ours:
   * somebody else broadcast it. The money moved as signed, so the claim is
   * `mined` under that transaction. The claim is written again if a refused
   * send had removed it. What we spent on a send of our own that reverted
   * stays recorded.
   */
  async settledByAnother(row: X402Payment, hash: string): Promise<void> {
    const data = { status: 'mined', txHash: hash, settledRaw: row.valueRaw, error: null };
    await this.prisma.x402Payment.upsert({
      where: { id: row.id },
      update: data,
      create: {
        id: row.id,
        mcpServerId: row.mcpServerId,
        callKey: row.callKey,
        fingerprint: row.fingerprint,
        payer: row.payer,
        nonce: row.nonce,
        valueRaw: row.valueRaw,
        validBefore: row.validBefore,
        ...data,
      },
    });
  }

  /** Throws an {@link X402Error} when no settlement can go out now: fees, or the day's budget. */
  async assertCanSettle(relayer: Relayer): Promise<void> {
    await relayer.assertCanSend(await spentSince(new Date(Date.now() - DAY_MS), this.prisma));
  }

  /**
   * Bring the claims of MCP tool calls that were left unfinished to what the
   * chain says (`settlement-reconcile.ts`).
   */
  async reconcileCalls(relayer: Relayer, staleMs: number, now = new Date()): Promise<number> {
    return this.reconcile.reconcileCalls(relayer, staleMs, now);
  }

  /**
   * Bring the claims of orders, wallet withdrawals and treasury payouts that
   * a send left unfinished to what the chain says (`settlement-reconcile.ts`).
   */
  async reconcileSends(chain: ChainReader, now = new Date()): Promise<SendsReconciled> {
    return this.reconcile.reconcileSends(chain, now);
  }
}
