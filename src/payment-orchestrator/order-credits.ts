import { definedCredits, orderCompanyId } from '../credits/credit-company';
import type { Fulfilment } from './fulfilment';
import { subscriptionOrderKind } from './subscription-changes';

/**
 * The credits of an order: granted when it is paid, taken back when it is
 * refunded, always in the transaction of the payment.
 */

/**
 * Grant the credits an order bought, once per order. A subscription grants
 * what its product defines per period; a one-time order grants what its
 * price defines (a pack is sold in sizes, one price each), or failing that
 * its product. Never both.
 */
export async function handleCreditsGrant(host: Fulfilment, order: any, tx: any): Promise<void> {
  const price = order.price;
  const product = price?.product;
  if (!product) return;

  const kind = subscriptionOrderKind(order);
  const isSubscription = order.mode === 'SUBSCRIPTION' || !!kind;
  const productCredits = definedCredits(
    product.metadata?.creditsPerPeriod || product.metadata?.credits,
  );
  const amount = isSubscription
    ? productCredits
    : (definedCredits(price.metadata?.credits) ?? productCredits);
  if (!amount) return;

  const serviceId = product.serviceId;
  const companyId = orderCompanyId(order.metadata);

  // Credits are granted on the SAME transaction as the payment (tx) — never a
  // separate one. A failure here must roll the whole fulfilment back (the
  // webhook then retries) rather than be swallowed, otherwise a paid order can
  // silently grant nothing, and a later rollback would leave phantom credits.
  if (isSubscription) {
    // For subscriptions, find the subscription to get period end
    const subscription = order.subscriptionId
      ? await tx.subscription.findUnique({ where: { id: order.subscriptionId } })
      : await tx.subscription.findFirst({
          where: {
            userId: order.userId,
            priceId: order.priceId,
            status: { in: ['trialing', 'active', 'past_due'] },
          },
          orderBy: { updatedAt: 'desc' },
        });

    const periodEnd =
      subscription?.currentPeriodEnd || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    await host.credits.resetForPeriod(
      {
        userId: order.userId,
        serviceId,
        newBalance: amount,
        resetsAt: periodEnd,
        // Stamped so a refund of this order can find what it granted.
        orderId: order.id,
        source: {
          source: 'subscription',
          periodStart: subscription?.currentPeriodStart ?? undefined,
          periodEnd,
          companyId,
        },
      },
      tx,
    );
  } else {
    await host.credits.grant(
      {
        userId: order.userId,
        serviceId,
        amount,
        description: `Credits from order ${order.id}`,
        orderId: order.id,
        source: { source: 'pack', companyId },
      },
      tx,
    );
  }
}

/**
 * Take back the credits this order paid for.
 *
 * Two things were wrong here. The call was `creditsService.refund`, which
 * *added* credits — so refunding a 100-credit purchase left the customer with
 * 200 and their money back. And subscription grants were written by
 * `resetForPeriod` without an `orderId`, so this lookup found nothing and a
 * refunded subscription payment took back none of its credits at all.
 *
 * Reversals are skipped for grants already reversed, so a second refund
 * attempt on the same order cannot double-debit.
 */

export async function handleCreditsRefund(host: Fulfilment, order: any, tx: any): Promise<void> {
  const grants = await tx.creditUsage.findMany({
    where: { orderId: order.id, type: 'grant' },
    include: { creditBalance: true },
  });
  if (grants.length === 0) return;

  const alreadyReversed = await tx.creditUsage.count({
    where: { orderId: order.id, type: 'purchase_reversal' },
  });
  if (alreadyReversed > 0) {
    host.logger.warn(
      `Credits for order ${order.id} were already revoked — skipping (refund replayed?)`,
    );
    return;
  }

  // On the same tx as the order refund so they commit together: a paid order
  // must not be marked refunded while the credits it bought stay in place.
  for (const grant of grants) {
    await host.credits.revokeGrant(
      {
        userId: grant.userId,
        serviceId: grant.creditBalance.serviceId ?? undefined,
        amount: grant.amount,
        orderId: order.id,
        grant: { id: grant.id, metadata: grant.metadata },
      },
      tx,
    );
  }
}
