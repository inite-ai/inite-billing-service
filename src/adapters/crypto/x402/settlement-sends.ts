import type { Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../../common/services/prisma.service';
import { X402Error } from './protocol';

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
export const DAY_MS = 24 * 60 * 60 * 1000;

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

export const STOPPED_MID_SEND = 'the process sending it stopped before it answered';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The sending half of {@link Settlements}: one claimed authorization goes on
 * chain at a time, the claim that is `sending` being the one whose turn it is.
 * It takes the turn, sends, and records what the send answered.
 */
export class SettlementSends {
  constructor(
    private readonly prisma: PrismaService,
    private readonly line: SubmitLine,
    private readonly timing: SubmitTiming,
    private readonly logger: Logger,
    /** `Settlements.release`: a claim whose turn never came is given up. */
    private readonly release: (claimId: string) => Promise<void>,
  ) {}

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
      return spentSince(new Date(now - DAY_MS), tx);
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
}

/** What the relayer has spent on fees since `since`, read on the connection given. */
export async function spentSince(since: Date, db: Prisma.TransactionClient): Promise<bigint> {
  const rows = await db.x402Payment.findMany({
    where: { createdAt: { gte: since }, feeWei: { not: null } },
    select: { feeWei: true },
  });
  return rows.reduce((sum, row) => sum + BigInt(row.feeWei ?? '0'), 0n);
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
