import type { Logger } from '@nestjs/common';
import type { X402Payment } from '@prisma/client';
import { PrismaService } from '../../../common/services/prisma.service';
import { noteForOperator } from '../../../payment-orchestrator/operator-items';
import { X402_CHAIN } from './protocol';
import type { Relayer } from './relayer';
import { DAY_MS, STOPPED_MID_SEND, SubmitTiming } from './settlement-sends';

/**
 * A send whose outcome is not known is not called lost before this: the node
 * that did not show its transfer a moment ago may show it on the next look.
 */
export const UNDECIDED_AFTER_MS = 10 * 60 * 1000;
/**
 * How long after an order's payment is known to be on chain the watcher has to
 * record its transfer. It polls every 30 s, so half an hour without a row is
 * not the watcher being slow.
 */
export const NO_TRANSFER_AFTER_MS = 30 * 60 * 1000;
/** A payment without its transfer is looked for this long; the item is written once. */
const NO_TRANSFER_WATCH_MS = 6 * 60 * 60 * 1000;
/** Past an authorization's `validBefore` by this much on our clock, the chain's clock is past it too. */
const CHAIN_SLACK_MS = 2 * 60 * 1000;
/** A claim the chain can no longer take: its authorization lapsed with the nonce unused. */
export const NEVER_SENT = 'never reached the chain: the authorization lapsed unused';
/** The kind of the operator item written for a claim that code cannot settle. */
export const X402_CLAIM_UNDECIDED = 'x402_claim_undecided';

/** The part of the relayer the reconcile uses: it reads the chain and cannot send. */
export type ChainReader = Pick<Relayer, 'exactUsed' | 'landedTransfer' | 'receipt' | 'address'>;

export interface SendsReconciled {
  /** Claims found paid on chain, with the transaction that paid them. */
  settled: number;
  /** Claims that can never be paid: nothing was sent before the authorization lapsed. */
  dead: number;
  /** Claims handed to a person. */
  undecided: number;
}

/**
 * The reconciling half of {@link Settlements}: claims a send left unfinished
 * are brought to what the chain says. It reads the chain and changes rows; it
 * sends nothing.
 */
export class SettlementReconcile {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: Logger,
    private readonly timing: SubmitTiming,
    /** `Settlements.confirm`: the receipt of a sent transaction, recorded on its claim. */
    private readonly confirm: (
      relayer: Pick<Relayer, 'receipt'>,
      hash: `0x${string}`,
      claimId: string,
      waitMs?: number,
    ) => Promise<boolean | null>,
  ) {}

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

  /**
   * Bring the claims of orders, wallet withdrawals and treasury payouts that
   * a send left unfinished to what the chain says. `reconcileCalls` does this
   * for tool calls; these had nothing, so a process that stopped mid-send left
   * a claim `sending` (then `failed`, once another send took the turn from
   * it) whether or not its transaction went out.
   *
   * It reads the chain and changes rows. It sends nothing: the reader it is
   * given has no way to. And a claim becomes `mined` only with the
   * transaction that paid it in hand:
   *
   * - `submitted`: the receipt decides, `mined` or `reverted`.
   * - nonce spent, and a transaction on chain moved the signed amount from
   *   the payer to the payee under it: `mined`, with that transaction.
   * - nonce spent and no such transaction found (the token calls a cancelled
   *   nonce spent too, and the search goes back three hours): nothing is
   *   decided here. After {@link UNDECIDED_AFTER_MS} a person is asked.
   * - nonce unspent, authorization lapsed: it can never be paid. `failed`
   *   with {@link NEVER_SENT}, and not looked at again.
   * - nonce unspent, authorization still valid: a `sending` claim whose
   *   process stopped becomes `failed`, which passes the turn on; the
   *   transaction may still be on its way, so the next sweep looks again.
   *
   * A withdrawal follows its claim, since its row is what the wallet's owner
   * reads. An order is paid by the crypto watcher from the transfer it
   * records, not from here; a treasury payout by the treasury's own reconcile.
   */
  async reconcileSends(chain: ChainReader, now = new Date()): Promise<SendsReconciled> {
    const done: SendsReconciled = { settled: 0, dead: 0, undecided: 0 };
    const rows = await this.prisma.x402Payment.findMany({
      where: {
        mcpServerId: null,
        status: { in: ['sending', 'submitted', 'failed'] },
        updatedAt: { lt: new Date(now.getTime() - this.timing.leaseMs) },
        // A lapsed authorization can no longer change on chain; a day of looks after it is enough.
        validBefore: { gt: new Date(now.getTime() - DAY_MS) },
        OR: [{ error: null }, { error: { not: NEVER_SENT } }],
      },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });
    for (const row of rows) {
      // Each claim on its own: one the chain does not answer for is asked
      // about again by the next sweep, and the rest are still looked at.
      try {
        const outcome = await this.reconcileSend(chain, row, now);
        if (outcome) done[outcome]++;
      } catch (error: any) {
        this.logger.warn(`x402 claim ${row.id} could not be reconciled: ${error?.message}`);
      }
    }
    try {
      done.undecided += await this.noteMissingTransfers(now);
    } catch (error: any) {
      this.logger.warn(`Could not look for x402 payments without a transfer: ${error?.message}`);
    }
    return done;
  }

  private async reconcileSend(
    chain: ChainReader,
    row: X402Payment,
    now: Date,
  ): Promise<keyof SendsReconciled | null> {
    const lapsed = row.validBefore.getTime() + CHAIN_SLACK_MS < now.getTime();

    if (row.status === 'submitted' && row.txHash) {
      const mined = await this.confirm(chain, row.txHash as `0x${string}`, row.id, 2_000);
      if (mined === true) {
        await this.withdrawalSettled(row, row.txHash);
        return 'settled';
      }
      if (mined === false) {
        if (row.withdrawalId) {
          await this.prisma.walletWithdrawal.updateMany({
            where: { id: row.withdrawalId, status: { in: ['signing', 'submitted'] } },
            data: { status: 'reverted' },
          });
        }
        return null;
      }
      // No receipt yet. While the authorization is valid the transaction may
      // still be mined; after that the nonce says what became of it.
      if (!lapsed) return null;
    }

    const payer = row.payer as `0x${string}`;
    const nonce = row.nonce as `0x${string}`;
    if (await chain.exactUsed(payer, nonce)) {
      const to = await this.payee(row);
      const hash = to
        ? await chain.landedTransfer({ from: payer, to, value: BigInt(row.valueRaw), nonce })
        : null;
      if (!hash) {
        if (row.createdAt.getTime() > now.getTime() - UNDECIDED_AFTER_MS) return null;
        const reason = to ? 'spent_without_transfer' : 'no_payee';
        return (await this.askOperator(row, reason)) ? 'undecided' : null;
      }
      const fee = await this.feeOf(chain, hash);
      const settled = await this.prisma.x402Payment.updateMany({
        where: { id: row.id, status: row.status },
        data: {
          status: 'mined',
          txHash: hash,
          settledRaw: row.valueRaw,
          error: null,
          ...(fee === null ? {} : { feeWei: fee }),
        },
      });
      if (settled.count === 0) return null;
      await this.withdrawalSettled(row, hash);
      this.logger.warn(`x402 claim ${row.id} was left ${row.status}; it is on chain in ${hash}`);
      return 'settled';
    }

    if (lapsed) {
      const dead = await this.prisma.x402Payment.updateMany({
        where: { id: row.id, status: row.status },
        data: { status: 'failed', error: NEVER_SENT },
      });
      if (dead.count === 0) return null;
      if (row.withdrawalId) {
        await this.prisma.walletWithdrawal.updateMany({
          where: { id: row.withdrawalId, status: { in: ['signing', 'submitted'] } },
          data: { status: 'failed', error: NEVER_SENT },
        });
      }
      return 'dead';
    }

    if (row.status === 'sending') {
      await this.prisma.x402Payment.updateMany({
        where: { id: row.id, status: 'sending' },
        data: { status: 'failed', error: STOPPED_MID_SEND },
      });
    }
    return null;
  }

  /** Who the authorization of a claim pays: it is on the row the claim was made for. */
  private async payee(row: X402Payment): Promise<`0x${string}` | null> {
    let to: string | undefined;
    if (row.withdrawalId) {
      to = (
        await this.prisma.walletWithdrawal.findUnique({
          where: { id: row.withdrawalId },
          select: { to: true },
        })
      )?.to;
    } else if (row.invoiceId?.startsWith(TREASURY_CLAIM)) {
      const payoutId = row.invoiceId.split(':')[1] ?? '';
      if (UUID.test(payoutId)) {
        to = (
          await this.prisma.treasuryPayout.findUnique({
            where: { id: payoutId },
            select: { to: true },
          })
        )?.to;
      }
    } else if (row.invoiceId) {
      to = (
        await this.prisma.cryptoInvoice.findUnique({
          where: { invoiceId: row.invoiceId },
          select: { receiverAddress: true },
        })
      )?.receiverAddress;
    }
    return to && /^0x[0-9a-fA-F]{40}$/.test(to) ? (to as `0x${string}`) : null;
  }

  /** What the transaction cost, when it was the relayer's own; null when it was not, or is not known. */
  private async feeOf(chain: ChainReader, hash: `0x${string}`): Promise<string | null> {
    const receipt = await chain.receipt(hash, 2_000).catch(() => null);
    if (!receipt || receipt.from?.toLowerCase() !== chain.address.toLowerCase()) return null;
    return (receipt.gasUsed * receipt.effectiveGasPrice).toString();
  }

  /** A withdrawal whose transfer is on chain says so, whatever the request that sent it was told. */
  private async withdrawalSettled(row: X402Payment, hash: string): Promise<void> {
    if (!row.withdrawalId) return;
    await this.prisma.walletWithdrawal.updateMany({
      where: { id: row.withdrawalId, status: { in: ['signing', 'submitted', 'failed'] } },
      data: { status: 'mined', txHash: hash, error: null },
    });
  }

  /**
   * Payments of orders that are on chain and have no transfer in the books.
   *
   * An order is not paid by its claim: the watcher sees the transfer arrive
   * in the rail's wallet, records it and settles the invoice. A claim that is
   * `mined` with no transfer recorded under its transaction, half an hour on,
   * is money that reached the wallet and that nothing here will act on. Code
   * cannot say why (the watcher's node, a wallet since changed), so a person
   * is asked, once.
   */
  private async noteMissingTransfers(now: Date): Promise<number> {
    const paid = (
      await this.prisma.x402Payment.findMany({
        where: {
          mcpServerId: null,
          withdrawalId: null,
          orderId: { not: null },
          invoiceId: { not: null },
          status: 'mined',
          txHash: { not: null },
          updatedAt: {
            gte: new Date(now.getTime() - NO_TRANSFER_WATCH_MS),
            lt: new Date(now.getTime() - NO_TRANSFER_AFTER_MS),
          },
        },
        orderBy: { updatedAt: 'asc' },
        take: 200,
      })
    ).filter((row) => !row.invoiceId!.startsWith(TREASURY_CLAIM));
    if (paid.length === 0) return 0;

    const hashes = paid.map((row) => row.txHash!.toLowerCase());
    const recorded = new Set(
      (
        await this.prisma.cryptoTransfer.findMany({
          where: { chain: X402_CHAIN, txHash: { in: hashes, mode: 'insensitive' } },
          select: { txHash: true },
        })
      ).map((transfer) => transfer.txHash.toLowerCase()),
    );
    let asked = 0;
    for (const row of paid) {
      if (recorded.has(row.txHash!.toLowerCase())) continue;
      if (await this.askOperator(row, 'no_transfer_row')) asked++;
    }
    return asked;
  }

  /** Hand a claim to a person, once per claim and reason. True when this call wrote the item. */
  private async askOperator(row: X402Payment, reason: UndecidedReason): Promise<boolean> {
    const key = `${row.id}:${reason}`;
    const known = await this.prisma.operatorItem.findUnique({
      where: { key: `${X402_CLAIM_UNDECIDED}:${key}` },
      select: { id: true },
    });
    if (known) return false;
    await noteForOperator(this.prisma, {
      kind: X402_CLAIM_UNDECIDED,
      key,
      orderId: row.orderId ?? undefined,
      detail: {
        reason,
        what: UNDECIDED[reason],
        claimId: row.id,
        claimStatus: row.status,
        payer: row.payer,
        nonce: row.nonce,
        valueRaw: row.valueRaw,
        validBefore: row.validBefore.toISOString(),
        txHash: row.txHash,
        invoiceId: row.invoiceId,
        withdrawalId: row.withdrawalId,
      },
    });
    this.logger.error(
      `x402 claim ${row.id} needs a person (${reason}): ${UNDECIDED[reason]} See /v1/admin/operator-items`,
    );
    return true;
  }
}

/** A treasury payout's claim names its payout where an order's names its invoice: `treasury:<payout>:<attempt>`. */
const TREASURY_CLAIM = 'treasury:';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type UndecidedReason = 'spent_without_transfer' | 'no_payee' | 'no_transfer_row';

/** What the operator item says for each reason. Nothing was moved or marked paid for any of them. */
const UNDECIDED: Record<UndecidedReason, string> = {
  spent_without_transfer:
    'The authorization is used on chain, and no transaction that moved its amount to its payee was found in the last three hours of blocks. It was cancelled by the payer, or it was paid longer ago than that. The claim is left as it is.',
  no_payee:
    'The authorization is used on chain, and the row that says whom it pays (invoice, withdrawal or payout) is gone, so the transfer could not be looked for. The claim is left as it is.',
  no_transfer_row:
    'The payment is on chain and the watcher has recorded no transfer under its transaction, so the order was not settled from it. Check the watcher of the network and the wallet the invoice named.',
};
