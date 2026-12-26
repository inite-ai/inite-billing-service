import { Prisma } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import type { Fulfilment } from './fulfilment';

/**
 * The affiliate commissions of an order: earned when it is paid, voided (and
 * their credit unwound) when it is refunded.
 */

/**
 * Void the commissions a refunded order generated, and take back what was
 * already credited for them.
 *
 * A settled ('earned') commission has already been added to
 * `Affiliate.totalEarned`. Voiding it without unwinding that credit left the
 * affiliate's balance permanently carrying a sale that never happened — every
 * refund raised what they appeared to be owed, and the withdrawal path
 * authorised against exactly that number.
 *
 * Both halves run in the caller's money transaction, commissions locked before
 * the affiliate row — the same order the settlement job takes them in, so the
 * two cannot deadlock.
 */
export async function voidAffiliateCommissions(
  host: Fulfilment,
  orderId: string,
  tx: any,
): Promise<void> {
  // Settled commissions: void and unwind their credit. RETURNING gives exactly
  // the rows this statement changed, so a commission the settlement job is
  // flipping concurrently is counted once, by whichever transaction wins.
  const settled: Array<{ affiliate_id: string; amount: any }> = await tx.$queryRaw(Prisma.sql`
    UPDATE billing.affiliate_commissions
       SET status = 'voided'::billing."CommissionStatus",
           updated_at = NOW()
     WHERE order_id = ${orderId}::uuid
       AND status = 'earned'::billing."CommissionStatus"
    RETURNING affiliate_id, amount
  `);

  const creditedByAffiliate = new Map<string, Decimal>();
  for (const row of settled) {
    const current = creditedByAffiliate.get(row.affiliate_id) ?? new Decimal(0);
    creditedByAffiliate.set(row.affiliate_id, current.plus(new Decimal(row.amount)));
  }

  for (const [affiliateId, credited] of creditedByAffiliate) {
    await tx.affiliate.update({
      where: { id: affiliateId },
      data: { totalEarned: { decrement: credited } },
    });
  }

  // Unsettled commissions were never credited — voiding them is the whole job.
  await tx.affiliateCommission.updateMany({
    where: { orderId, status: 'pending' },
    data: { status: 'voided' },
  });

  // Commissions already covered by a payout are real money that has left, or
  // is leaving. They are deliberately not voided — but nobody was being told,
  // and clawing them back is a decision for whoever runs the programme.
  const alreadyPaid = await tx.affiliateCommission.count({
    where: { orderId, status: 'paid' },
  });
  if (alreadyPaid > 0) {
    host.logger.warn(
      `Order ${orderId} was refunded after ${alreadyPaid} of its commissions were paid out — ` +
        `those commissions stand and need a manual clawback`,
    );
  }
}

/**
 * Handle affiliate commission using multi-level referral system.
 * Commissions are calculated on the original amount (before promo code discount).
 */
export async function handleAffiliateCommission(
  host: Fulfilment,
  order: any,
  tx: any,
): Promise<void> {
  // Determine serviceId from product
  const serviceId = order.price?.product?.serviceId || undefined;

  // Commissions are calculated on the amount the user actually paid (after
  // discount). Handed on as the database returned it (a Decimal): the
  // commission engine does its arithmetic in decimal, and a JS number in
  // between would drop digits of a large amount.
  const commissionBasisAmount = order.amount;

  // Deliberately not caught. The swallow that used to be here protected
  // nothing: a database-level failure poisons the surrounding transaction, so
  // every step after this one — credits, the payment.succeeded event — failed
  // anyway, just with a misleading error. What it did do is let an
  // application-level failure commit: `processMultiLevelCommissions` burns the
  // referral's one-shot `firstOrderPaid` flag before it writes a single
  // commission row, so a swallowed error committed a referral marked as
  // converted with nothing to show for it — and the atomic check-and-set means
  // no later run will ever try again. Letting it throw rolls the flag back with
  // everything else and the webhook retries the whole settlement.
  await host.affiliates.processMultiLevelCommissions(
    order.id,
    order.userId,
    commissionBasisAmount,
    order.currency,
    serviceId,
    tx,
  );
}
