import type { Wallet, WalletAgent } from '@prisma/client';
import { formatUnits, type PublicClient } from 'viem';
import { PrismaService } from '../common/services/prisma.service';
import { USDC_ABI } from '../adapters/crypto/x402/relayer';
import { Authorization, usdcAddress } from '../adapters/crypto/x402/protocol';
import { lockFundingWallet, sharedLimitExceeded } from './agent-budget';
import { AgentLimits, usdc } from './agent-limits';
import { PaymentRefused } from './payment-refusal';
import { uptoNonceUsed } from './upto-pay';
import { WalletAgentsService, dayAgo, startOfMonth } from './wallet-agents.service';
import { PaymentTerms } from './x402-client';

/**
 * The record of an agent's payments as the limits read it: a payment takes
 * its room in the day and the month before it is signed, and gives it back
 * only when the chain says its authorization can no longer be used.
 */
/**
 * How far past the end of an authorization's window the chain's clock must
 * be before an unused nonce is called expired (as for a checkout charge).
 */
export const CHAIN_SLACK_MS = 2 * 60 * 1000;

export class AgentPaymentReservations {
  constructor(
    private readonly prisma: PrismaService,
    private readonly agents: WalletAgentsService,
    /** The chain client of the service, asked for when a read is needed. */
    private readonly client: () => Promise<PublicClient>,
  ) {}

  /**
   * Record the payment before it is signed, under a wallet lock, so two
   * payments at once cannot both fit the same room in the day and month limits.
   *
   * A payment under an operation key has a nonce derived from the request,
   * so its repeat finds the first one's row. That row is used again instead
   * of a second one: counted once, and `replayed` if it was already paid.
   */
  async reserve(
    agent: WalletAgent,
    limits: AgentLimits,
    input: {
      operationHash: string | null;
      url: URL;
      terms: PaymentTerms;
      authorization: Authorization;
    },
  ) {
    const amount = input.terms.amount;
    const validBefore = new Date(Number(input.authorization.validBefore) * 1000);
    return this.prisma.$transaction(async (tx) => {
      await lockFundingWallet(tx, agent.walletId);
      const { operationHash } = input;
      const earlier = await tx.walletAgentPayment.findFirst({
        where: {
          OR: [{ nonce: input.authorization.nonce }, ...(operationHash ? [{ operationHash }] : [])],
        },
      });
      if (
        earlier &&
        (earlier.agentId !== agent.id ||
          earlier.nonce !== input.authorization.nonce ||
          (earlier.operationHash && earlier.operationHash !== operationHash))
      ) {
        throw new PaymentRefused(
          'operation_conflict',
          'This payment cannot be signed for this operation. Check the original outcome.',
        );
      }
      const now = new Date();
      // Still counted against the limits: paid, being signed, or refused but usable.
      const counted =
        earlier &&
        (earlier.status === 'paid' ||
          earlier.status === 'signing' ||
          (earlier.status === 'refused' && earlier.validBefore > now));
      if (earlier && counted) {
        if (earlier.status === 'paid') return { payment: earlier, replayed: true };
        // Every repeat signs its own window, and all of those signatures are
        // usable. The row keeps the latest end among them, whichever repeat
        // got here last, or `reconcile` would call the payment expired while
        // a signature already handed out can still land.
        // Only over a row that has no end yet. The seller's answer to the
        // attempt in flight is written outside this lock; an unconditional
        // write here put `signing` back over the `paid` it had just become.
        const open = await tx.walletAgentPayment.updateMany({
          where: { id: earlier.id, status: { in: ['signing', 'refused'] } },
          data: {
            status: 'signing',
            validBefore: earlier.validBefore > validBefore ? earlier.validBefore : validBefore,
            operationHash,
          },
        });
        const payment = await tx.walletAgentPayment.findUniqueOrThrow({
          where: { id: earlier.id },
        });
        if (open.count === 1) return { payment, replayed: false };
        if (payment.status === 'paid') return { payment, replayed: true };
        throw new PaymentRefused(
          'payment_unresolved',
          'The previous authorization still needs reconciliation',
        );
      }
      if (earlier?.status === 'refused') {
        throw new PaymentRefused(
          'payment_unresolved',
          'The previous authorization still needs reconciliation',
        );
      }
      const windows = { day: dayAgo(now), month: startOfMonth(now) };
      const exceeded = await sharedLimitExceeded(tx, agent.walletId, amount, windows);
      if (exceeded)
        throw new PaymentRefused(
          'over_wallet_' + exceeded + '_limit',
          'This payment exceeds the shared wallet ' + exceeded + ' limit',
        );
      const [today, month] = await Promise.all([
        this.agents.spentSince(agent.id, windows.day, tx),
        this.agents.spentSince(agent.id, windows.month, tx),
      ]);
      if (today + amount > usdc(limits.daily)) {
        throw new PaymentRefused(
          'over_daily_limit',
          `This would pass the agent's limit of ${limits.daily} a day (${formatUnits(today, 6)} spent)`,
        );
      }
      if (month + amount > usdc(limits.monthly)) {
        throw new PaymentRefused(
          'over_monthly_limit',
          `This would pass the agent's limit of ${limits.monthly} a month (${formatUnits(month, 6)} spent)`,
        );
      }
      // Expired or failed under the same key: no longer counted, so it takes its room again.
      if (earlier) {
        const payment = await tx.walletAgentPayment.update({
          where: { id: earlier.id },
          data: { status: 'signing', validBefore, operationHash, error: null, createdAt: now },
        });
        return { payment, replayed: false };
      }
      const payment = await tx.walletAgentPayment.create({
        data: {
          agentId: agent.id,
          operationHash,
          url: input.url.toString().slice(0, 2000),
          merchant: input.url.origin,
          payTo: input.terms.payTo,
          valueRaw: amount.toString(),
          nonce: input.authorization.nonce,
          validBefore,
          description: input.terms.description?.slice(0, 500),
        },
      });
      return { payment, replayed: false };
    });
  }

  /**
   * Payments whose authorization has expired without a known end: settle
   * them from the chain. Used after all (the seller put it on chain late) →
   * paid; otherwise expired, and no longer counted.
   *
   * That is a payment the seller refused, and one left at `signing`: the
   * process stopped between the record and the seller's answer. Without the
   * second, such a row counted against the day and the month for good.
   *
   * `expired` gives the payment's room back, so it is the chain's word and
   * the chain's clock: the nonce is unused in a block whose own time is past
   * the end of the window, with a margin. This server's clock said so the
   * moment the window closed, while a node a few blocks behind, or a
   * transfer mined in the window's last block, still showed the nonce
   * unused; the row was then `expired` with the money moved.
   */
  async reconcile(wallet: Wallet) {
    const lapsed = await this.prisma.walletAgentPayment.findMany({
      where: {
        agent: { walletId: wallet.id, kind: 'agent' },
        status: { in: ['refused', 'signing'] },
        validBefore: { lte: new Date() },
      },
      orderBy: { validBefore: 'asc' },
      take: 10,
    });
    if (lapsed.length === 0) return;
    for (const row of lapsed) {
      const state = await this.spent(wallet, row.nonce);
      // A chain that cannot be read decides nothing.
      if (!state) continue;
      const over = state.at.getTime() > row.validBefore.getTime() + CHAIN_SLACK_MS;
      if (!state.used && !over) continue;
      // A concurrent retry may have extended this authorization during the RPC.
      await this.prisma.walletAgentPayment.updateMany({
        where: {
          id: row.id,
          status: row.status,
          validBefore: row.validBefore,
          updatedAt: row.updatedAt,
        },
        data: { status: state.used ? 'paid' : 'expired' },
      });
    }
  }

  /**
   * Whether the chain has spent a payment's nonce, and the time of the block
   * that says so. An exact payment spends a USDC nonce, one priced as a
   * maximum a Permit2 nonce; a row's nonce is one or the other, and both are
   * read in the same block. Null when the chain could not be read.
   */
  async spent(wallet: Wallet, nonce: string): Promise<{ used: boolean; at: Date } | null> {
    try {
      const client = await this.client();
      const block = await client.getBlock({ blockTag: 'latest' });
      const [exact, upto] = await Promise.all([
        client.readContract({
          address: usdcAddress(),
          abi: USDC_ABI,
          functionName: 'authorizationState',
          args: [wallet.address as `0x${string}`, nonce as `0x${string}`],
          blockNumber: block.number,
        }),
        uptoNonceUsed(
          client,
          wallet.address as `0x${string}`,
          nonce as `0x${string}`,
          block.number,
        ),
      ]);
      return { used: exact || upto, at: new Date(Number(block.timestamp) * 1000) };
    } catch {
      return null;
    }
  }

  /**
   * The seller's answer to a signed payment, written on its row.
   *
   * Success is `paid`. Anything else is `refused`, and only over a row that
   * has no end yet: two repeats of one payment carry the same nonce, the
   * seller settles it for one and refuses the other, and the refusal used to
   * overwrite `paid` and erase its transaction. When the chain already shows
   * the nonce spent, the payment was made whatever the seller answered, and
   * the row says `paid`. Returns whether it did.
   */
  async conclude(
    wallet: Wallet,
    payment: { id: string; nonce: string },
    answer: { ok: boolean; httpStatus: number; txHash: string | null },
  ): Promise<{ settled: boolean }> {
    const facts = {
      httpStatus: answer.httpStatus,
      ...(answer.txHash ? { txHash: answer.txHash } : {}),
    };
    if (answer.ok) {
      await this.prisma.walletAgentPayment
        .update({ where: { id: payment.id }, data: { status: 'paid', ...facts } })
        .catch(() => undefined);
      return { settled: true };
    }
    const state = await this.spent(wallet, payment.nonce);
    if (state?.used) {
      await this.prisma.walletAgentPayment
        .update({ where: { id: payment.id }, data: { status: 'paid', ...facts } })
        .catch(() => undefined);
      return { settled: true };
    }
    await this.prisma.walletAgentPayment
      .updateMany({
        where: { id: payment.id, status: { in: ['signing', 'refused'] } },
        data: { status: 'refused', ...facts },
      })
      .catch(() => undefined);
    return { settled: false };
  }
}
