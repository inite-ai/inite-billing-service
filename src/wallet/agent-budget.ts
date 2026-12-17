import { BadRequestException } from '@nestjs/common';
import type { Prisma, Wallet } from '@prisma/client';
import { formatUnits } from 'viem';
import { usdc } from './agent-limits';

export interface AgentBudget {
  daily: string;
  monthly: string;
}

export function budgetColumns(input: AgentBudget | null) {
  if (input === null) return { agentDailyRaw: null, agentMonthlyRaw: null };
  const amount = /^\d{1,12}(\.\d{1,6})?$/;
  if (!amount.test(input.daily) || !amount.test(input.monthly)) {
    throw new BadRequestException('Use non-negative USDC amounts with up to six decimals');
  }
  return {
    agentDailyRaw: usdc(input.daily).toString(),
    agentMonthlyRaw: usdc(input.monthly).toString(),
  };
}

type Caps = Pick<Wallet, 'agentDailyRaw' | 'agentMonthlyRaw'>;

export function describeBudget(caps: Caps) {
  const display = (value: string | null) => (value === null ? null : formatUnits(BigInt(value), 6));
  return { daily: display(caps.agentDailyRaw), monthly: display(caps.agentMonthlyRaw) };
}

// Owner updates and reservations serialize on the same funding account.
// Acquire before reading either policy or usage in the transaction.
export async function lockFundingWallet(tx: Prisma.TransactionClient, walletId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${walletId}))`;
}

export async function sharedLimitExceeded(
  tx: Prisma.TransactionClient,
  walletId: string,
  amount: bigint,
  windows: { day: Date; month: Date },
) {
  const caps = await tx.wallet.findUniqueOrThrow({
    where: { id: walletId },
    select: { agentDailyRaw: true, agentMonthlyRaw: true },
  });
  if (caps.agentDailyRaw === null && caps.agentMonthlyRaw === null) return null;
  // Count active authorizations even across a window boundary. A seller
  // refusal is inconclusive until reconciliation establishes expiry.
  const rows = await tx.walletAgentPayment.findMany({
    where: {
      agent: { walletId, kind: 'agent' },
      OR: [
        { status: { in: ['signing', 'refused'] } },
        {
          status: 'paid',
          createdAt: { gte: windows.day < windows.month ? windows.day : windows.month },
        },
      ],
    },
    select: { status: true, createdAt: true, valueRaw: true },
  });
  let day = amount;
  let month = amount;
  for (const row of rows) {
    const value = BigInt(row.valueRaw);
    if (row.status !== 'paid' || row.createdAt >= windows.day) day += value;
    if (row.status !== 'paid' || row.createdAt >= windows.month) month += value;
  }
  if (caps.agentDailyRaw !== null && day > BigInt(caps.agentDailyRaw)) return 'daily';
  if (caps.agentMonthlyRaw !== null && month > BigInt(caps.agentMonthlyRaw)) return 'monthly';
  return null;
}
