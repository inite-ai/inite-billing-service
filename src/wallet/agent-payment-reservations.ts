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
        const payment = await tx.walletAgentPayment.update({
          where: { id: earlier.id },
          data: {
            status: 'signing',
            validBefore: earlier.validBefore > validBefore ? earlier.validBefore : validBefore,
            operationHash,
          },
        });
        return { payment, replayed: false };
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
   */
  async reconcile(wallet: Wallet) {
    const lapsed = await this.prisma.walletAgentPayment.findMany({
      where: {
        agent: { walletId: wallet.id, kind: 'agent' },
        status: { in: ['refused', 'signing'] },
        validBefore: { lte: new Date() },
      },
      take: 10,
    });
    if (lapsed.length === 0) return;
    const client = await this.client();
    for (const row of lapsed) {
      // An exact payment spends a USDC nonce, one priced as a maximum a
      // Permit2 nonce; the row's nonce is one or the other.
      const used = await Promise.all([
        client.readContract({
          address: usdcAddress(),
          abi: USDC_ABI,
          functionName: 'authorizationState',
          args: [wallet.address as `0x${string}`, row.nonce as `0x${string}`],
        }),
        uptoNonceUsed(client, wallet.address as `0x${string}`, row.nonce as `0x${string}`),
      ])
        .then(([exact, upto]) => exact || upto)
        .catch(() => null);
      // A concurrent retry may have extended this authorization during the RPC.
      if (used !== null)
        await this.prisma.walletAgentPayment.updateMany({
          where: {
            id: row.id,
            status: row.status,
            validBefore: row.validBefore,
            updatedAt: row.updatedAt,
          },
          data: { status: used ? 'paid' : 'expired' },
        });
    }
  }
}
