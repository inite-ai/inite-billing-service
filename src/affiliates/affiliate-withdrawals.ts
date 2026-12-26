import { Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { PrismaService } from '../common/services/prisma.service';
import { MoneyInput } from '../common/money';
import { availableIn, currencyBalances } from './affiliate-ledger';
import { minWithdrawalOf, requestedAmount } from './affiliate-money';
import { mapPayoutToDto } from './affiliate-mappers';

/**
 * What an affiliate can take out and the request to take it: the balance per
 * currency off the commission ledger, and a withdrawal that covers whole
 * settled commissions in one transaction with the affiliate row locked.
 *
 * Built by `AffiliatesService` with its logger.
 */
export class AffiliateWithdrawals {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: Logger,
  ) {}

  /**
   * Balance, per currency, off the commission ledger.
   *
   * `totalEarned - totalPaid` used to be the answer. It counted a euro and a
   * dollar as the same unit, and it kept counting commissions the customer had
   * been refunded for — every refund raised the balance it reported. The
   * per-currency figures below come from the commissions themselves, where a
   * voided one simply isn't there. The two flat totals stay for the existing
   * response shape; `canWithdraw` no longer asks the cross-currency roll-up a
   * question it cannot answer, because a withdrawal only ever happens within one
   * currency.
   */
  async getBalance(affiliateId: string) {
    const affiliate = await this.prisma.affiliate.findUnique({
      where: { id: affiliateId },
      include: { service: true },
    });
    if (!affiliate) throw new NotFoundException(`Affiliate not found: ${affiliateId}`);

    const balances = await currencyBalances(this.prisma, affiliateId);
    const minWithdrawal = minWithdrawalOf(affiliate.service);

    const available = balances.reduce(
      (sum, balance) => sum.plus(balance.available),
      new Decimal(0),
    );

    return {
      totalEarned: affiliate.totalEarned.toString(),
      totalPaid: affiliate.totalPaid.toString(),
      available: available.toFixed(4),
      canWithdraw: balances.some((balance) => new Decimal(balance.available).gte(minWithdrawal)),
      minWithdrawalAmount: minWithdrawal.toString(),
      balances,
    };
  }

  /**
   * `amount` absent: everything available in the currency. Given, it is a
   * decimal (a string from the HTTP route) compared with the balance as one:
   * the exact balance passes, one ten-thousandth more does not.
   */
  async requestWithdrawal(affiliateId: string, amount?: MoneyInput | null, currency?: string) {
    const payoutCurrency = (currency || 'USD').toUpperCase();

    // The whole request runs in one transaction with the affiliate row locked so
    // two concurrent withdrawals (or a withdrawal racing the monthly auto-payout)
    // can't both pass the balance check and double-spend. Critically, the payout
    // is reconciled against settled commissions: the exact commissions it covers
    // are linked (payoutId) and marked 'paid', so the monthly AffiliatePayout
    // processor — which only picks up payoutId=null 'earned' commissions — can
    // never pay them a second time.
    return this.prisma.$transaction(async (tx) => {
      // Serialize concurrent withdrawals for this affiliate (TOCTOU guard).
      await tx.$queryRaw(Prisma.sql`
        SELECT id FROM billing.affiliates WHERE id = ${affiliateId}::uuid FOR UPDATE
      `);

      const affiliate = await tx.affiliate.findUnique({
        where: { id: affiliateId },
        include: { service: true },
      });
      if (!affiliate) throw new NotFoundException(`Affiliate not found: ${affiliateId}`);
      if (affiliate.status !== 'active') {
        throw new BadRequestException('Affiliate account is not active');
      }

      // Re-check for an in-flight payout inside the lock.
      const pendingPayout = await tx.affiliatePayout.findFirst({
        where: { affiliateId, status: { in: ['pending', 'processing'] } },
      });
      if (pendingPayout) {
        throw new BadRequestException('You already have a pending withdrawal request');
      }

      // What is withdrawable in THIS currency, taken from the commissions that
      // would fund it — not from `totalEarned - totalPaid`, which adds every
      // currency together and still counts commissions voided by a refund.
      const available = await availableIn(tx, affiliateId, payoutCurrency);
      const minWithdrawal = minWithdrawalOf(affiliate.service);

      const target = amount != null ? requestedAmount(amount) : available;
      if (target.lte(0)) {
        throw new BadRequestException(`Nothing to withdraw in ${payoutCurrency}`);
      }
      if (target.gt(available)) {
        throw new BadRequestException(
          `Insufficient balance. Available: ${available.toFixed(2)} ${payoutCurrency}`,
        );
      }

      // Cover whole settled ('earned'), not-yet-paid commissions oldest-first, up
      // to the requested amount. Commissions are indivisible, so the payout total
      // is the sum actually covered (== available when withdrawing everything).
      const settled = await tx.affiliateCommission.findMany({
        where: {
          affiliateId,
          status: 'earned',
          payoutId: null,
          currency: payoutCurrency,
        },
        orderBy: { earnedAt: 'asc' },
      });

      const selected: typeof settled = [];
      let sum = new Decimal(0);
      for (const commission of settled) {
        const next = sum.plus(commission.amount);
        if (next.gt(target)) break; // don't exceed the requested/available amount
        selected.push(commission);
        sum = next;
      }

      if (selected.length === 0) {
        throw new BadRequestException(
          `No settled ${payoutCurrency} commissions are available to withdraw`,
        );
      }
      if (sum.lt(minWithdrawal)) {
        throw new BadRequestException(`Minimum withdrawal amount is ${minWithdrawal.toString()}`);
      }

      const now = new Date();
      const payout = await tx.affiliatePayout.create({
        data: {
          affiliateId,
          periodStart: selected[0].earnedAt ?? now,
          periodEnd: now,
          totalAmount: sum,
          currency: payoutCurrency,
          status: 'pending',
        },
      });

      await tx.affiliateCommission.updateMany({
        where: { id: { in: selected.map((c) => c.id) } },
        data: { payoutId: payout.id, status: 'paid' },
      });

      await tx.affiliate.update({
        where: { id: affiliateId },
        data: { totalPaid: { increment: sum } },
      });

      this.logger.log(
        `Withdrawal request: ${payout.id}, amount: ${sum.toString()} ${payoutCurrency} (${selected.length} commissions)`,
      );
      return mapPayoutToDto(payout);
    });
  }
}
