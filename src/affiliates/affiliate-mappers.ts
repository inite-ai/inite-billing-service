import {
  AffiliateResponseDto,
  ReferralResponseDto,
  CommissionResponseDto,
  PayoutResponseDto,
} from '../common/dto/affiliate.dto';

/**
 * A row of the affiliate tables as the API answers it: amounts as strings,
 * absent values left out. No database, no state; the referral link is built
 * from the frontend address the caller passes.
 */
export function mapAffiliateToDto(affiliate: any, baseUrl: string): AffiliateResponseDto {
  return {
    id: affiliate.id,
    userId: affiliate.userId,
    referralCode: affiliate.referralCode,
    status: affiliate.status,
    commissionRate: affiliate.commissionRate.toString(),
    totalEarned: affiliate.totalEarned.toString(),
    totalPaid: affiliate.totalPaid.toString(),
    referralUrl: `${baseUrl}?ref=${affiliate.referralCode}`,
    createdAt: affiliate.createdAt,
  };
}

export function mapReferralToDto(referral: any): ReferralResponseDto {
  return {
    id: referral.id,
    referredUserId: referral.referredUserId,
    firstOrderPaid: referral.firstOrderPaid,
    firstOrderId: referral.firstOrderId || undefined,
    createdAt: referral.createdAt,
  };
}

export function mapCommissionToDto(commission: any): CommissionResponseDto {
  return {
    id: commission.id,
    orderId: commission.orderId,
    amount: commission.amount.toString(),
    commissionRate: commission.commissionRate.toString(),
    currency: commission.currency,
    status: commission.status,
    earnedAt: commission.earnedAt || undefined,
    createdAt: commission.createdAt,
  };
}

export function mapPayoutToDto(payout: any): PayoutResponseDto {
  return {
    id: payout.id,
    periodStart: payout.periodStart,
    periodEnd: payout.periodEnd,
    totalAmount: payout.totalAmount.toString(),
    currency: payout.currency,
    status: payout.status,
    payoutDate: payout.payoutDate || undefined,
    createdAt: payout.createdAt,
  };
}
