import type { WalletTopup, WalletWithdrawal } from '@prisma/client';
import { formatUnits } from 'viem';
import { USDC_DECIMALS } from './withdrawal-input';

/**
 * A wallet's top-ups and withdrawals as the person sees them, and the rail's
 * deposit statuses in the wallet's own words.
 */
export const TOPUP_STATUS: Record<string, string> = {
  PENDING: 'pending',
  FIAT_PAID: 'paid',
  PROCESSING: 'paid',
  COMPLETED: 'completed',
  EXPIRED: 'expired',
  FAILED: 'failed',
  REFUNDED: 'refunded',
};

export function describeTopup(topup: WalletTopup) {
  return {
    kind: 'topup' as const,
    id: topup.id,
    rail: topup.rail,
    amount: (topup.value / 100).toFixed(2),
    currency: topup.currency,
    status: topup.status,
    createdAt: topup.createdAt,
  };
}

export function describeWithdrawal(withdrawal: WalletWithdrawal) {
  return {
    kind: 'withdrawal' as const,
    id: withdrawal.id,
    to: withdrawal.to,
    amount: formatUnits(BigInt(withdrawal.valueRaw), USDC_DECIMALS),
    currency: 'USDC',
    status: withdrawal.status,
    txHash: withdrawal.txHash,
    expiresAt: withdrawal.validBefore,
    createdAt: withdrawal.createdAt,
  };
}
