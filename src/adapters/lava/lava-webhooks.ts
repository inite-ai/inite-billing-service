import { BadRequestException, Logger } from '@nestjs/common';
import { RAILS } from '../../common/connectors/rail';
import { WebhookParseResult } from '../../common/interfaces/payment-rail-adapter.interface';
import { PrismaService } from '../../common/services/prisma.service';
import { LavaApi } from './lava-api';

/** Events that are recorded, not processed as a payment — nothing here to settle. */
export const LAVA_UNMATCHED_EVENT = 'lava.event.unmatched';

/**
 * Turning a lava.top webhook into the event and the entity the processor
 * works on: purchase and subscription events by contract, refunds and
 * chargebacks by matching them to the sale.
 */
export class LavaWebhooks {
  constructor(
    private readonly prisma: PrismaService,
    private readonly api: LavaApi,
    private readonly logger: Logger,
  ) {}

  /**
   * A lava.top webhook.
   *
   * Purchase and subscription events carry `eventType` and `contractId`.
   * Refund and chargeback events are a different shape — `event_type` and a
   * `data` object with no contract id at all — and used to be thrown out as
   * invalid, which lava.top answers by retrying nineteen times. They are
   * matched to the sale by product offer, buyer email and amount.
   */
  async handleWebhook(rawPayload: any): Promise<WebhookParseResult> {
    const refundType = rawPayload?.event_type;
    if (refundType === 'refund.success' || refundType === 'chargeback.initiated') {
      return this.handleRefund(rawPayload);
    }

    const eventType = rawPayload?.eventType;
    const contractId = rawPayload?.contractId;
    if (!eventType || !contractId) {
      throw new BadRequestException('Invalid lava.top webhook: missing eventType or contractId');
    }

    const eventMap: Record<string, string> = {
      'payment.success': 'payment.paid',
      'payment.failed': 'payment.failed',
      'subscription.recurring.payment.success': 'subscription.renewed',
      'subscription.recurring.payment.failed': 'subscription.renewal_failed',
      'subscription.cancelled': 'subscription.cancelled',
    };
    const mapped = eventMap[eventType] || eventType;

    // Our subscription is anchored to the contract that started it. Renewals
    // name it in parentContractId; a cancellation carries only the latest
    // contract, so its parent is looked up.
    let entityId = contractId;
    if (eventType.startsWith('subscription.')) {
      entityId = rawPayload.parentContractId || (await this.parentOf(contractId)) || contractId;
    }

    return {
      webhookId: `lava_${contractId}_${mapped}`,
      eventType: mapped,
      entityId,
      rail: RAILS.LAVA,
      payload: rawPayload,
    };
  }

  private async parentOf(contractId: string): Promise<string | null> {
    // Already the first contract of a subscription we know.
    const known = await this.prisma.subscription.findFirst({
      where: { rail: RAILS.LAVA, providerSubscriptionId: contractId },
      select: { id: true },
    });
    if (known) return contractId;
    try {
      const invoice = await this.api.call(
        await this.api.getConfig(),
        `/api/v2/invoices/${encodeURIComponent(contractId)}`,
      );
      return invoice?.parentInvoice?.id ?? null;
    } catch (error: any) {
      this.logger.warn(
        `Could not resolve parent of lava.top contract ${contractId}: ${error.message}`,
      );
      return null;
    }
  }

  private async handleRefund(rawPayload: any): Promise<WebhookParseResult> {
    const data = rawPayload.data ?? {};
    const eventId = rawPayload.event_id || data.refund_id || data.chargeback_id;
    const email = data.customer_email;
    const offerId = data.product?.tier_id;
    const amount = Number(data.amount);

    const candidates = email
      ? await this.prisma.paymentIntent.findMany({
          where: { rail: RAILS.LAVA, status: 'paid' },
          orderBy: { createdAt: 'desc' },
          take: 200,
        })
      : [];
    const matches = candidates.filter((candidate) => {
      const s = (candidate.snapshot as Record<string, any>) || {};
      const sameBuyer = String(s.buyerEmail ?? '').toLowerCase() === String(email).toLowerCase();
      const sameOffer = !offerId || !s.lava_offer_id || s.lava_offer_id === offerId;
      // A converted sale was charged — and is refunded — in dollars.
      const charged = s.fx ? Number(s.fx.charged) : Number(candidate.amount);
      const sameAmount = !Number.isFinite(amount) || Math.abs(charged - amount) < 0.01;
      return sameBuyer && sameOffer && sameAmount;
    });
    // The event names no contract, so a buyer with two sales alike is a guess
    // either way: taking one back by order of creation could revoke the wrong
    // access. Two or more matches are recorded for a person to settle.
    const intent = matches.length === 1 ? matches[0] : undefined;

    if (!intent?.providerIntentId) {
      this.logger.warn(
        matches.length > 1
          ? `lava.top ${rawPayload.event_type} ${eventId} matches ${matches.length} paid orders (${amount}); left for review`
          : `lava.top ${rawPayload.event_type} ${eventId} matches no paid order (${amount})`,
      );
      return {
        webhookId: `lava_${eventId}_${rawPayload.event_type}`,
        eventType: LAVA_UNMATCHED_EVENT,
        entityId: String(eventId),
        rail: RAILS.LAVA,
        payload: rawPayload,
      };
    }

    // A partial refund leaves the sale standing; a full refund or a chargeback
    // takes the money back, and the access it paid for goes with it.
    const full = rawPayload.event_type === 'chargeback.initiated' || data.refund_type !== 'partial';
    const snapshot = (intent.snapshot as Record<string, any>) || {};
    await this.prisma.paymentIntent.update({
      where: { id: intent.id },
      data: {
        snapshot: {
          ...snapshot,
          lavaRefund: { eventType: rawPayload.event_type, eventId, full, data },
        },
      },
    });

    return {
      webhookId: `lava_${eventId}_${rawPayload.event_type}`,
      eventType: full ? 'payment.refunded' : LAVA_UNMATCHED_EVENT,
      entityId: intent.providerIntentId,
      rail: RAILS.LAVA,
      payload: rawPayload,
    };
  }
}
