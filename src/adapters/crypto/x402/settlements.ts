import { Logger } from '@nestjs/common';
import type { Prisma, X402Payment } from '@prisma/client';
import { PrismaService } from '../../../common/services/prisma.service';
import { loadCryptoSettings } from '../crypto-config';
import { DecodedPayment, X402Error, X402_CHAIN } from './protocol';
import { Relayer, baseClient } from './relayer';
import { relayerSigner } from './signer';
import { RelayerKeys } from './relayer-key';

/** Taking the relayer's turn is one short transaction at a time, under this lock. */
const RELAYER_LOCK = 402_402;
/**
 * A send that has not answered by now is given up on: the claim is kept as
 * `failed`, since it may still reach the network, and the turn passes on.
 */
export const SEND_TIMEOUT_MS = 45_000;
/**
 * How long a claim may stay `sending`. A send is given up on after
 * {@link SEND_TIMEOUT_MS}, so a claim still `sending` past this belongs to a
 * process that stopped, and the next one in line takes the turn from it.
 */
export const SENDING_LEASE_MS = 60_000;
/** How long a claim waits for the turn before it is refused with `relayer_busy`. */
export const TURN_WAIT_MS = 30_000;
/** The turn is a few statements: it neither waits long for a connection nor runs long. */
const TURN_TX_OPTIONS = { maxWait: 5_000, timeout: 10_000 };
/** How often a claim that found the turn taken by another process asks again. */
const TURN_POLL_MS = 150;
/** How long to wait for the transaction to land before answering. Base makes a block every 2 s. */
export const RECEIPT_WAIT_MS = 20_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** What an authorization is for: an x402 payment of an order or of one MCP tool call, or a wallet withdrawal. */
export type SettlementPurpose =
  | { orderId: string; invoiceId: string }
  | { withdrawalId: string }
  | { mcpServerId: string; callKey: string; fingerprint: string };

export type Claim =
  | { claimed: true; row: X402Payment }
  /** Someone already took this authorization on — a retry, a replay. */
  | { claimed: false; existing: X402Payment | null };

/**
 * The submits of one process, in the order they arrived: each waits for the
 * one before it in memory, holding nothing. Only the first in line asks the
 * database for the relayer's turn, so the database is polled by at most one
 * claim per process.
 */
export class SubmitLine {
  private last: Promise<void> = Promise.resolve();

  async next<T>(work: () => Promise<T>): Promise<T> {
    const before = this.last;
    let leave!: () => void;
    this.last = new Promise<void>((resolve) => (leave = resolve));
    await before;
    try {
      return await work();
    } finally {
      leave();
    }
  }
}

export interface SubmitTiming {
  turnWaitMs: number;
  sendTimeoutMs: number;
  leaseMs: number;
}

/** Every `Settlements` of the process stands in this one line. */
const PROCESS_LINE = new SubmitLine();

const STOPPED_MID_SEND = 'the process sending it stopped before it answered';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Putting EIP-3009 USDC authorizations on chain through the relayer — for
 * x402 payments and for withdrawals from INITE wallets alike.
 *
 * Every authorization is claimed once by (payer, nonce) before anything is
 * sent; transactions go out one at a time, the claim that is `sending` being
 * the one whose turn it is; their fees come out of one daily budget. A
 * refusal before sending releases the claim; anything that might have reached
 * the network keeps it, so one authorization is never sent twice.
 */
export class Settlements {
  private readonly logger = new Logger(Settlements.name);
  private readonly keys: RelayerKeys;
  private readonly timing: SubmitTiming;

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
   * for `amount`, given what the relayer has spent on fees today.
   *
   * Three steps, and no database connection is held across the second:
   *
   * 1. Take the turn: one short transaction marks the claim `sending` and
   *    reads the day's spend. No other claim is `sending`, so that figure is
   *    everything sent before this one.
   * 2. Send. The relayer's account nonce is read fresh, which is why sends go
   *    out one at a time.
   * 3. Record the hash and the fee as `submitted`; that passes the turn on.
   *
   * It used to be one transaction: an advisory lock, the send, the record.
   * Everyone waiting for the lock held a pool connection for as long as the
   * sends ahead took, up to 45 s each, out of a pool of 20 that every request
   * shares.
   *
   * A process that stops between 1 and 3 leaves the claim `sending`, with or
   * without a transaction on the network. After {@link SENDING_LEASE_MS} the
   * next submit, or `reconcileCalls`, makes it `failed`: the state a send of
   * unknown outcome has always had, and the claim on the authorization stays.
   */
  async submitWith(
    claimId: string,
    amount: bigint,
    send: (spentToday: bigint) => Promise<{ hash: `0x${string}`; maxCostWei: bigint }>,
  ): Promise<`0x${string}`> {
    const arrived = Date.now();
    return this.line.next(async () => {
      const spent = await this.takeTurn(claimId, arrived + this.timing.turnWaitMs);
      const sending = send(spent);
      let sent: { hash: `0x${string}`; maxCostWei: bigint };
      try {
        sent = await withTimeout(sending, this.timing.sendTimeoutMs);
      } catch (error: any) {
        if (error instanceof X402Error) {
          // Refused before anything was sent: the authorization is still the
          // payer's, free to be used again once the reason is gone.
          await this.prisma.x402Payment.delete({ where: { id: claimId } }).catch(() => undefined);
        } else {
          // It may or may not have reached the network. Keep the claim.
          await this.markFailed(claimId, error);
        }
        if (error instanceof SendTimedOut) {
          // The send is still running and cannot be called back. If it
          // answers, a transaction is on the network: its hash is recorded.
          sending.then((late) => this.recordSent(claimId, amount, late)).catch(() => undefined);
        }
        throw error;
      }
      try {
        await this.recordSent(claimId, amount, sent);
      } catch (error: any) {
        // On the network, and the row would not take it. The hash is tried
        // once more with the failure: the fee then counts against the day and
        // the reconcile has a transaction to look for.
        await this.markFailed(claimId, error, sent);
        throw error;
      }
      return sent.hash;
    });
  }

  private async markFailed(
    claimId: string,
    error: any,
    sent?: { hash: `0x${string}`; maxCostWei: bigint },
  ): Promise<void> {
    await this.prisma.x402Payment
      .update({
        where: { id: claimId },
        data: {
          status: 'failed',
          error: String(error?.message ?? error),
          ...(sent ? { txHash: sent.hash, feeWei: sent.maxCostWei.toString() } : {}),
        },
      })
      .catch(() => undefined);
  }

  /**
   * Wait for the relayer's turn and take it. Returns what the relayer has
   * spent on fees over the last 24 hours. An {@link X402Error} when the turn
   * did not come by `deadline`: nothing was sent, so the claim is released.
   */
  private async takeTurn(claimId: string, deadline: number): Promise<bigint> {
    let trouble: unknown;
    for (;;) {
      if (Date.now() <= deadline) {
        try {
          const spent = await this.tryTurn(claimId);
          if (spent !== null) return spent;
        } catch (error) {
          if (error instanceof ClaimNotSendable) throw error;
          // The database did not answer, or the pool had no connection. That
          // is not a send of unknown outcome: nothing has been sent yet.
          trouble = error;
        }
      }
      if (Date.now() + TURN_POLL_MS > deadline) {
        if (trouble) {
          this.logger.warn(
            `x402 claim ${claimId} could not take the relayer's turn: ${(trouble as Error)?.message}`,
          );
        }
        await this.release(claimId).catch(() => undefined);
        throw new X402Error(
          'relayer_busy',
          'Other payments are being settled right now; try again in a moment',
        );
      }
      await sleep(TURN_POLL_MS + Math.floor(Math.random() * 50));
    }
  }

  /**
   * One attempt at the turn, in one short transaction: null when another
   * claim is `sending`. The advisory lock is held for these few statements
   * only, so that two claims cannot both find the turn free.
   */
  private tryTurn(claimId: string): Promise<bigint | null> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RELAYER_LOCK})`;
      const now = Date.now();
      // Only a claim of the last day can be sent, so only those can be
      // `sending`: the three statements below read the same day of rows, by
      // the index on `created_at`, as the sum of the day's fees does.
      const recent = { createdAt: { gte: new Date(now - DAY_MS) } };
      // A process that stopped mid-send: what it sent, if anything, is unknown.
      await tx.x402Payment.updateMany({
        where: {
          ...recent,
          status: 'sending',
          updatedAt: { lt: new Date(now - this.timing.leaseMs) },
        },
        data: { status: 'failed', error: STOPPED_MID_SEND },
      });
      const other = await tx.x402Payment.findFirst({
        where: { ...recent, status: 'sending', id: { not: claimId } },
        select: { id: true },
      });
      if (other) return null;
      const mine = await tx.x402Payment.updateMany({
        where: { ...recent, id: claimId, status: 'claimed' },
        data: { status: 'sending' },
      });
      // Not ours to send: released, already sent, or claimed more than a day
      // ago. Nothing of it is touched.
      if (mine.count === 0) throw new ClaimNotSendable(claimId);
      // On the transaction's own connection, and after the turn is ours: the
      // rows of every earlier send are committed, none is in flight.
      return this.spentSince(new Date(now - DAY_MS), tx);
    }, TURN_TX_OPTIONS);
  }

  /**
   * The send answered: its hash and the most it can cost. Tried again when
   * the write fails, because the transaction is on the network by now and
   * this row is the only record of its hash.
   */
  private async recordSent(
    claimId: string,
    amount: bigint,
    sent: { hash: `0x${string}`; maxCostWei: bigint },
  ): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.prisma.x402Payment.update({
          where: { id: claimId },
          data: {
            status: 'submitted',
            txHash: sent.hash,
            feeWei: sent.maxCostWei.toString(),
            settledRaw: amount.toString(),
            error: null,
          },
        });
        return;
      } catch (error) {
        if (attempt === 3) throw error;
        await sleep(200 * attempt);
      }
    }
  }

  /**
   * Wait for the transaction and record what it cost. True mined, false
   * reverted, null still pending after the wait.
   */
  async confirm(
    relayer: Relayer,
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
    await relayer.assertCanSend(await this.spentSince(new Date(Date.now() - DAY_MS), this.prisma));
  }

  /**
   * Bring the claims of MCP tool calls that were left unfinished to what the
   * chain says. A claim is left so when the process died, the RPC did not
   * answer or the transaction was slower than the wait:
   *
   * - `submitted`: the receipt decides, `mined` or `reverted`.
   * - `claimed`, `sending` or `failed`, nonce spent on chain: it was sent
   *   after all, `mined`.
   * - `sending`, nonce unspent: its process stopped mid-send, `failed`.
   * - `claimed`, nonce unspent, older than `staleMs`: nothing was sent, the
   *   claim goes and the key with it.
   *
   * A `failed` claim whose nonce is unspent stays: its transaction may still
   * be on its way until the authorization lapses, and the key is refused.
   */
  async reconcileCalls(relayer: Relayer, staleMs: number, now = new Date()): Promise<number> {
    const rows = await this.prisma.x402Payment.findMany({
      where: {
        mcpServerId: { not: null },
        status: { in: ['claimed', 'sending', 'submitted', 'failed'] },
        updatedAt: { lt: new Date(now.getTime() - Math.max(staleMs, this.timing.leaseMs)) },
        // A lapsed authorization can no longer change on chain; one look after it is enough.
        validBefore: { gt: new Date(now.getTime() - DAY_MS) },
      },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });
    let changed = 0;
    for (const row of rows) {
      try {
        if (row.status === 'submitted' && row.txHash) {
          const mined = await this.confirm(relayer, row.txHash as `0x${string}`, row.id, 2_000);
          if (mined !== null) changed++;
          else if (row.validBefore.getTime() < now.getTime()) {
            // No receipt and the authorization has lapsed: it can no longer land.
            await this.prisma.x402Payment.updateMany({
              where: { id: row.id, status: 'submitted' },
              data: { status: 'failed', error: 'not mined before the authorization lapsed' },
            });
            changed++;
          }
          continue;
        }
        const payer = row.payer as `0x${string}`;
        const spent =
          (await relayer.exactUsed(payer, row.nonce as `0x${string}`)) ||
          (await relayer.uptoUsed(payer, BigInt(row.nonce)));
        if (spent) {
          await this.prisma.x402Payment.updateMany({
            where: { id: row.id, status: row.status },
            data: { status: 'mined', settledRaw: row.settledRaw ?? row.valueRaw },
          });
          changed++;
        } else if (row.status === 'claimed') {
          changed += (
            await this.prisma.x402Payment.deleteMany({ where: { id: row.id, status: 'claimed' } })
          ).count;
        } else if (row.status === 'sending') {
          // Its process stopped mid-send and the nonce is unspent so far: the
          // transaction may still be on its way, as for any `failed` claim.
          changed += (
            await this.prisma.x402Payment.updateMany({
              where: { id: row.id, status: 'sending' },
              data: { status: 'failed', error: STOPPED_MID_SEND },
            })
          ).count;
        }
      } catch {
        // The chain did not answer for this one; the next sweep asks again.
      }
    }
    return changed;
  }

  private async spentSince(since: Date, db: Prisma.TransactionClient): Promise<bigint> {
    const rows = await db.x402Payment.findMany({
      where: { createdAt: { gte: since }, feeWei: { not: null } },
      select: { feeWei: true },
    });
    return rows.reduce((sum, row) => sum + BigInt(row.feeWei ?? '0'), 0n);
  }
}

/** A claim that is not `claimed` was asked to be sent: released meanwhile, or sent already. */
export class ClaimNotSendable extends Error {
  constructor(claimId: string) {
    super(`x402 claim ${claimId} is not there to be sent`);
  }
}

/** A send that did not answer in time: nobody knows yet whether it went out. */
export class SendTimedOut extends Error {
  constructor(ms: number) {
    super(`The relayer did not answer within ${ms / 1000} s`);
  }
}

/** `work`, or {@link SendTimedOut} after `ms`. The work itself cannot be called back. */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SendTimedOut(ms)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
