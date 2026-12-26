import { IntentStatus } from '../common/types/payment-state.types';
import type { Fulfilment } from './fulfilment';
import { subscriptionOrderKind } from './subscription-changes';

/**
 * An attempt and its order: what a payment attempt's new state does to the
 * order it was for, and where money goes that no order can take.
 */

/**
 * What an attempt's new state does to the order it was for. An attempt is
 * not the order: the order is ended only by the last attempt that could pay
 * it, and a renewal order is not ended by attempts at all. Money that comes
 * for an order that cannot take it is kept (UnappliedPayment), never dropped
 * and never granted twice. Runs with the order locked.
 */
export async function applyAttemptToOrder(
  host: Fulfilment,
  tx: any,
  intent: any,
  newStatus: IntentStatus,
  paidSnapshot?: Record<string, any>,
): Promise<void> {
  const order = intent.order;
  const setOrder = (status: string) =>
    tx.order.update({ where: { id: order.id }, data: { status, updatedAt: new Date() } });

  switch (newStatus) {
    case 'created':
      return;

    case 'opened':
      if (!intent.supersededAt && order.status === 'created') await setOrder('open');
      return;

    case 'paid': {
      if (order.status === 'created' || order.status === 'open') {
        await setOrder('paid');
        // Whatever else is open may still settle; it no longer counts as live.
        await tx.paymentIntent.updateMany({
          where: {
            orderId: order.id,
            id: { not: intent.id },
            status: { in: ['created', 'opened'] },
            supersededAt: null,
          },
          data: { supersededAt: new Date() },
        });
        await host.handleOrderPaid(order.id, tx, {
          ...intent,
          snapshot: paidSnapshot ?? intent.snapshot,
        });
        return;
      }
      await keepUnapplied(
        host,
        tx,
        intent,
        order.status === 'paid'
          ? 'already_paid'
          : order.status === 'refunded'
            ? 'order_refunded'
            : 'order_closed',
      );
      return;
    }

    case 'refunded': {
      const kept = await tx.unappliedPayment.updateMany({
        where: { paymentIntentId: intent.id },
        data: { status: 'refunded', resolvedAt: new Date() },
      });
      // Returning money that paid nothing takes nothing back.
      if (kept.count > 0 || order.status === 'refunded') return;
      await setOrder('refunded');
      await host.handleOrderRefunded(order.id, tx);
      return;
    }

    case 'failed':
    case 'expired': {
      if (order.status !== 'created' && order.status !== 'open') return;
      // Any attempt still open may pay it, one the buyer set aside included:
      // its provider does not know it was.
      const open = await tx.paymentIntent.findMany({
        where: {
          orderId: order.id,
          id: { not: intent.id },
          status: { in: ['created', 'opened'] },
        },
        select: { status: true, supersededAt: true },
      });
      const underWay = open.some((a: any) => a.status === 'opened' && !a.supersededAt);
      const renewal = subscriptionOrderKind(order)?.kind === 'renewal';
      if (open.length > 0 || renewal) {
        // Payable again, unless the chosen attempt is under way. A renewal
        // ends by its own clock.
        if (order.status === 'open' && !underWay) await setOrder('created');
        return;
      }
      await setOrder(newStatus);
      await host.handleOrderFailed(order.id, tx);
      return;
    }
  }
}

/** Money that paid no order: one row per attempt, for a person to settle. */
export async function keepUnapplied(
  host: Fulfilment,
  tx: any,
  intent: any,
  reason: string,
  settled?: { amount?: unknown; currency?: string },
): Promise<void> {
  const amount = settled?.amount ?? intent.amount;
  const currency = settled?.currency ?? intent.currency;
  await tx.unappliedPayment.upsert({
    where: { paymentIntentId: intent.id },
    update: {},
    create: {
      paymentIntentId: intent.id,
      orderId: intent.orderId,
      userId: intent.order.userId,
      rail: intent.rail,
      amount: String(amount),
      currency,
      providerRef: intent.providerIntentId,
      reason,
    },
  });
  host.logger.error(
    `Payment ${intent.id} (${intent.rail}) settled ${amount} ${currency} that order ${intent.orderId} cannot take (${reason}); kept for review`,
  );
  await host.outbox.emit(
    'billing.payment.unapplied',
    {
      payment_intent_id: intent.id,
      order_id: intent.orderId,
      user_id: intent.order.userId,
      amount: String(amount),
      currency,
      reason,
    },
    { serviceId: intent.order.price?.product?.serviceId ?? null, tx },
  );
}
