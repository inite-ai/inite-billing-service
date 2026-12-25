import type { Prisma, X402Payment } from '@prisma/client';
import { PrismaService } from '../../../common/services/prisma.service';
import { loadCryptoSettings } from '../crypto-config';
import { DecodedPayment, X402Error, X402_CHAIN } from './protocol';
import { Relayer, baseClient } from './relayer';
import { relayerSigner } from './signer';
import { RelayerKeys } from './relayer-key';

/** One relayer transaction at a time: its account nonce is read fresh for each. */
const RELAYER_LOCK = 402_402;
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
 * Putting EIP-3009 USDC authorizations on chain through the relayer — for
 * x402 payments and for withdrawals from INITE wallets alike.
 *
 * Every authorization is claimed once by (payer, nonce) before anything is
 * sent; transactions go out one at a time under a lock; their fees come out
 * of one daily budget. A refusal before sending releases the claim; anything
 * that might have reached the network keeps it, so one authorization is never
 * sent twice.
 */
export class Settlements {
  private readonly keys: RelayerKeys;

  constructor(private readonly prisma: PrismaService) {
    this.keys = new RelayerKeys(prisma);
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
   */
  async submitWith(
    claimId: string,
    amount: bigint,
    send: (spentToday: bigint) => Promise<{ hash: `0x${string}`; maxCostWei: bigint }>,
  ): Promise<`0x${string}`> {
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RELAYER_LOCK})`;
          // Read on the transaction's own connection. Through the pool, the
          // holder of the lock asked for a second connection while every
          // waiter on the lock held one: with the pool full of waiters nobody
          // moved until a timeout. The rows read are committed either way,
          // since a submit commits before the next one takes the lock.
          const spent = await this.spentSince(new Date(Date.now() - DAY_MS), tx);
          const sent = await send(spent);
          await tx.x402Payment.update({
            where: { id: claimId },
            data: {
              status: 'submitted',
              txHash: sent.hash,
              feeWei: sent.maxCostWei.toString(),
              settledRaw: amount.toString(),
            },
          });
          return sent.hash;
        },
        { timeout: 45_000, maxWait: 30_000 },
      );
    } catch (error: any) {
      if (error instanceof X402Error) {
        // Refused before anything was sent: the authorization is still the
        // payer's, free to be used again once the reason is gone.
        await this.prisma.x402Payment.delete({ where: { id: claimId } }).catch(() => undefined);
      } else {
        // It may or may not have reached the network. Keep the claim.
        await this.prisma.x402Payment
          .update({
            where: { id: claimId },
            data: { status: 'failed', error: String(error?.message ?? error) },
          })
          .catch(() => undefined);
      }
      throw error;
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
   * - `claimed` or `failed`, nonce spent on chain: it was sent after all, `mined`.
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
        status: { in: ['claimed', 'submitted', 'failed'] },
        updatedAt: { lt: new Date(now.getTime() - staleMs) },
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
