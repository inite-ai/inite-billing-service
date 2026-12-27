import { Logger } from '@nestjs/common';
import type { Wallet } from '@prisma/client';
import { noteForOperator } from '../common/operator-items';
import { PrismaService } from '../common/services/prisma.service';
import { CHAIN_SLACK_MS } from './agent-payment-reservations';

/** A payment the ledger calls paid for which the chain has no spent nonce, and never can have. */
export const AGENT_PAYMENT_NOT_ON_CHAIN = 'agent_payment_not_on_chain';
/** A payment the ledger called expired whose nonce the chain shows spent. */
export const AGENT_PAYMENT_EXPIRED_BUT_SPENT = 'agent_payment_expired_but_spent';
/** A spent nonce with no transfer of the signed amount to the payee under it. */
export const AGENT_PAYMENT_SPENT_WITHOUT_TRANSFER = 'agent_payment_spent_without_transfer';

/** How many rows of each kind one pass looks at. */
export const CHECK_BATCH = 25;
/**
 * How long after a payment was recorded the search for its transfer still
 * covers it: under the three hours of blocks `landedTransfer` goes back.
 */
export const TRANSFER_SEARCH_MS = 2 * 60 * 60 * 1000;

/** The two ledgers of agent payments: an agent in a person's wallet, and an agent's own wallet. */
export type Ledger = 'walletAgentPayment' | 'walletPayment';

/** What the check reads from the chain. It has no way to send anything. */
export interface AgentPaymentChain {
  /** Whether the nonce is spent (USDC or Permit2), and the time of the block that says so. Null: unread. */
  nonceState(
    wallet: Pick<Wallet, 'address'>,
    nonce: string,
  ): Promise<{ used: boolean; at: Date } | null>;
  /** The transaction that spent a USDC nonce and moved this amount to this payee, if it is found. */
  landedTransfer(a: {
    from: `0x${string}`;
    to: `0x${string}`;
    value: bigint;
    nonce: `0x${string}`;
  }): Promise<`0x${string}` | null>;
  /** Whether the USDC nonce itself is spent: an exact payment, not one priced as a maximum. */
  exactUsed(payer: `0x${string}`, nonce: `0x${string}`): Promise<boolean>;
  /** Settle a person's wallet's lapsed agent payments (AgentPaymentReservations.reconcile). */
  settleLapsed(wallet: Wallet): Promise<void>;
}

export interface ChainChecked {
  /** Rows without an end brought to one: paid or expired. */
  settled: number;
  /** Rows with an end that the chain agrees with. */
  verified: number;
  /** Rows the chain disagrees with: an operator item each. */
  mismatched: number;
}

interface Row {
  id: string;
  status: string;
  nonce: string;
  payTo: string;
  valueRaw: string;
  validBefore: Date;
  createdAt: Date;
  address: string;
}

/**
 * The ledgers of agent payments compared with the chain, on a schedule.
 *
 * WHY. A row was brought to what the chain says only when the same wallet
 * paid again: a wallet that paid once kept a `signing` row for good, and an
 * agent's own wallet had no comparison at all. And `paid` was the seller's
 * HTTP answer, `expired` this server's reading at one moment; nothing looked
 * at either again.
 *
 * Three passes, each reading the chain and changing only rows:
 *  - rows with no end (`signing`, `refused`) whose window is over become
 *    `paid` (nonce spent) or `expired` (unused, and the chain's clock past
 *    the window with a margin);
 *  - `paid` rows with no transaction are looked up once: the transfer found
 *    is written on the row; a nonce that is unused and can no longer be used
 *    is a mismatch;
 *  - `expired` rows are looked up once: a spent nonce is a mismatch, and the
 *    row becomes `paid`, which is what the limits must count.
 *
 * A mismatch is an operator item (/v1/admin/operator-items), written once
 * per payment. A chain that cannot be read decides nothing; the row is
 * looked at again by the next pass.
 */
export class AgentPaymentChainCheck {
  private readonly logger = new Logger(AgentPaymentChainCheck.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly chain: AgentPaymentChain,
  ) {}

  async run(now = new Date()): Promise<ChainChecked> {
    const done: ChainChecked = { settled: 0, verified: 0, mismatched: 0 };
    await this.settleDelegated(now, done);
    await this.settleOwn(now, done);
    for (const ledger of ['walletAgentPayment', 'walletPayment'] as const) {
      for (const row of await this.ended(ledger, now)) {
        try {
          await this.verify(ledger, row, now, done);
        } catch (error: any) {
          this.logger.warn(`Agent payment ${row.id} could not be checked: ${error?.message}`);
        }
      }
    }
    return done;
  }

  /** A person's wallets with lapsed rows: each settled by the code a payment itself runs. */
  private async settleDelegated(now: Date, done: ChainChecked): Promise<void> {
    const open = { status: { in: ['signing', 'refused'] }, validBefore: { lte: now } };
    const lapsed = await this.prisma.walletAgentPayment.findMany({
      where: { ...open, agent: { kind: 'agent' } },
      orderBy: { validBefore: 'asc' },
      take: CHECK_BATCH,
      select: { agent: { select: { wallet: true } } },
    });
    const wallets = new Map(lapsed.map((row) => [row.agent.wallet.id, row.agent.wallet]));
    for (const wallet of wallets.values()) {
      const where = { ...open, agent: { walletId: wallet.id, kind: 'agent' } };
      const before = await this.prisma.walletAgentPayment.count({ where });
      await this.chain.settleLapsed(wallet).catch((error: any) => {
        this.logger.warn(`Wallet ${wallet.id} could not be settled: ${error?.message}`);
      });
      done.settled += before - (await this.prisma.walletAgentPayment.count({ where }));
    }
  }

  /** An agent's own wallet: the same two endings, for rows nothing else returns to. */
  private async settleOwn(now: Date, done: ChainChecked): Promise<void> {
    const lapsed = await this.prisma.walletPayment.findMany({
      where: { status: { in: ['signing', 'refused'] }, validBefore: { lte: now } },
      orderBy: { validBefore: 'asc' },
      take: CHECK_BATCH,
      include: { wallet: { select: { address: true } } },
    });
    for (const row of lapsed) {
      const state = await this.chain.nonceState(row.wallet, row.nonce);
      if (!state) continue;
      const over = state.at.getTime() > row.validBefore.getTime() + CHAIN_SLACK_MS;
      if (!state.used && !over) continue;
      const ended = await this.prisma.walletPayment.updateMany({
        where: { id: row.id, status: row.status, validBefore: row.validBefore },
        data: { status: state.used ? 'paid' : 'expired' },
      });
      done.settled += ended.count;
    }
  }

  /** Rows with an end, not compared yet, whose window is over by more than the margin. */
  private async ended(ledger: Ledger, now: Date): Promise<Row[]> {
    const where = {
      chainCheckedAt: null,
      validBefore: { lt: new Date(now.getTime() - CHAIN_SLACK_MS) },
      OR: [{ status: 'paid', txHash: null }, { status: 'expired' }],
    };
    const page = { orderBy: { createdAt: 'asc' as const }, take: CHECK_BATCH };
    if (ledger === 'walletPayment') {
      const rows = await this.prisma.walletPayment.findMany({
        where,
        ...page,
        include: { wallet: { select: { address: true } } },
      });
      return rows.map((row) => ({ ...row, address: row.wallet.address }));
    }
    const rows = await this.prisma.walletAgentPayment.findMany({
      // A checkout charge is the relayer's to settle (X402SendsSweeper).
      where: { ...where, agent: { kind: 'agent' } },
      ...page,
      include: { agent: { select: { wallet: { select: { address: true } } } } },
    });
    return rows.map((row) => ({ ...row, address: row.agent.wallet.address }));
  }

  private async verify(ledger: Ledger, row: Row, now: Date, done: ChainChecked): Promise<void> {
    const state = await this.chain.nonceState({ address: row.address }, row.nonce);
    // Unread, or a node whose clock has not passed the window: the next pass asks again.
    if (!state || state.at.getTime() <= row.validBefore.getTime() + CHAIN_SLACK_MS) return;
    const checked = { chainCheckedAt: now };

    if (row.status === 'expired') {
      if (!state.used) return this.close(ledger, row, checked, done, 'verified');
      await this.mismatch(AGENT_PAYMENT_EXPIRED_BUT_SPENT, ledger, row);
      return this.close(ledger, row, { ...checked, status: 'paid' }, done, 'mismatched');
    }
    if (!state.used) {
      await this.mismatch(AGENT_PAYMENT_NOT_ON_CHAIN, ledger, row);
      return this.close(ledger, row, checked, done, 'mismatched');
    }
    const hash = await this.chain.landedTransfer({
      from: row.address as `0x${string}`,
      to: row.payTo as `0x${string}`,
      value: BigInt(row.valueRaw),
      nonce: row.nonce as `0x${string}`,
    });
    if (hash) return this.close(ledger, row, { ...checked, txHash: hash }, done, 'verified');
    // No transfer found. A payment priced as a maximum spends a Permit2 nonce
    // and logs no USDC authorization, and an old payment is past the search:
    // for those the spent nonce is what there is. A recent exact payment
    // whose transfer is not there (another amount, another payee, or the
    // nonce cancelled) is for a person to look at.
    const recent = row.createdAt.getTime() > now.getTime() - TRANSFER_SEARCH_MS;
    if (
      recent &&
      (await this.chain.exactUsed(row.address as `0x${string}`, row.nonce as `0x${string}`))
    ) {
      await this.mismatch(AGENT_PAYMENT_SPENT_WITHOUT_TRANSFER, ledger, row);
      return this.close(ledger, row, checked, done, 'mismatched');
    }
    return this.close(ledger, row, checked, done, 'verified');
  }

  private async close(
    ledger: Ledger,
    row: Row,
    data: Record<string, unknown>,
    done: ChainChecked,
    outcome: 'verified' | 'mismatched',
  ): Promise<void> {
    const where = { id: row.id, status: row.status, chainCheckedAt: null };
    const written =
      ledger === 'walletPayment'
        ? await this.prisma.walletPayment.updateMany({ where, data })
        : await this.prisma.walletAgentPayment.updateMany({ where, data });
    done[outcome] += written.count;
  }

  private async mismatch(kind: string, ledger: Ledger, row: Row): Promise<void> {
    await noteForOperator(this.prisma, {
      kind,
      key: row.nonce.toLowerCase(),
      detail: {
        ledger: ledger === 'walletPayment' ? 'wallet_payments' : 'wallet_agent_payments',
        paymentId: row.id,
        nonce: row.nonce,
        payer: row.address,
        payTo: row.payTo,
        valueRaw: row.valueRaw,
        recordedStatus: row.status,
        validBefore: row.validBefore.toISOString(),
      },
    });
    this.logger.error(`Agent payment ${row.id} (${row.status}) disagrees with the chain: ${kind}`);
  }
}
