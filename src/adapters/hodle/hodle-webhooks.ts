import { BadRequestException, Logger } from '@nestjs/common';
import { RAILS } from '../../common/connectors/rail';
import { WebhookParseResult } from '../../common/interfaces/payment-rail-adapter.interface';
import { PrismaService } from '../../common/services/prisma.service';
import { HODLE_WALLET_TOPUP_PREFIX } from './hodle-api';

/** Events that are recorded, not processed as a payment — nothing here to settle. */
export const HODLE_UNMATCHED_EVENT = 'hodle.event.unmatched';

/**
 * Turning a Hodle webhook into the event and the entity the processor works
 * on: deposit events by our deposit id, and Pix contestations (MED). The
 * signature is checked by the adapter before this is called.
 */
export class HodleWebhooks {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: Logger,
  ) {}

  /**
   * A Hodle webhook: `{ event, data }`, with our deposit id in `data.externalId`
   * (in `data.walletCharge.externalId` for a dispute). The PIX settling is the
   * sale; a full refund, or a dispute the payer's bank won, takes it back. A
   * failed delivery, a partial refund, and a dispute opened, rejected or
   * cancelled change nothing on our side and are only recorded.
   */
  async handleWebhook(rawPayload: any): Promise<WebhookParseResult> {
    const event = rawPayload?.event;
    const data = rawPayload?.data ?? {};
    if (event === 'WEBHOOK_TEST') {
      return {
        webhookId: `hodle_test_${data.eventId ?? Date.now()}`,
        eventType: HODLE_UNMATCHED_EVENT,
        entityId: 'test',
        rail: RAILS.HODLE,
        payload: rawPayload,
      };
    }
    if (typeof event === 'string' && event.startsWith('DISPUTE_')) {
      return this.handleDispute(event, rawPayload);
    }
    const externalId = data.externalId;
    if (!event || !externalId) {
      throw new BadRequestException('Invalid Hodle webhook: missing event or data.externalId');
    }

    let eventType = HODLE_UNMATCHED_EVENT;
    if (String(externalId).startsWith(HODLE_WALLET_TOPUP_PREFIX)) {
      // A wallet top-up: nothing of ours to settle.
    } else if (event === 'DEPOSIT_PIX_CONFIRMED' || event === 'DEPOSIT_ASSET_SUCCESS') {
      eventType = 'payment.paid';
    } else if (event === 'DEPOSIT_ASSET_REFUNDED' && data.status === 'REFUNDED') {
      eventType = 'payment.refunded';
    } else if (event.startsWith('DEPOSIT_')) {
      this.logger.warn(`Hodle ${event} for deposit ${externalId}: ${data.errorCode ?? ''}`);
    }

    return {
      webhookId: `hodle_${data.eventId ?? `${externalId}_${event}`}`,
      eventType,
      entityId: String(externalId),
      rail: RAILS.HODLE,
      payload: rawPayload,
    };
  }

  /**
   * A Pix contestation (MED): the payer's bank reports the transfer as fraud.
   * Opened, the amount is frozen; accepted, it goes back to the payer, and the
   * access it paid for goes with it; rejected or cancelled, it stays ours.
   */
  private async handleDispute(event: string, rawPayload: any): Promise<WebhookParseResult> {
    const data = rawPayload?.data ?? {};
    const externalId = data.walletCharge?.externalId;
    const disputeId = data.disputeId ?? data.endToEndId ?? 'unknown';
    const record = (entityId: string): WebhookParseResult => ({
      webhookId: `hodle_${data.eventId ?? `${disputeId}_${event}`}`,
      eventType: HODLE_UNMATCHED_EVENT,
      entityId,
      rail: RAILS.HODLE,
      payload: rawPayload,
    });

    if (!externalId) {
      this.logger.warn(`Hodle ${event} ${disputeId} names no deposit`);
      return record(String(disputeId));
    }
    if (event === 'DISPUTE_CREATED') {
      this.logger.warn(`Hodle Pix contested (MED ${disputeId}) for deposit ${externalId}`);
    }
    if (event !== 'DISPUTE_ACCEPTED') return record(String(externalId));

    const intent = await this.prisma.paymentIntent.findFirst({
      where: { providerIntentId: String(externalId), rail: RAILS.HODLE },
    });
    if (!intent) {
      this.logger.warn(`Hodle MED ${disputeId} accepted for unknown deposit ${externalId}`);
      return record(String(externalId));
    }
    // A MED can return part of a Pix; only the whole amount takes the purchase back.
    const owed = Math.round(Number(intent.amount) * 100);
    const value = Number(data.value);
    const full = !Number.isFinite(value) || value >= owed;
    const snapshot = (intent.snapshot as Record<string, any>) || {};
    await this.prisma.paymentIntent.update({
      where: { id: intent.id },
      data: {
        snapshot: {
          ...snapshot,
          hodleDispute: { status: 'ACCEPTED', disputeId, value, full, reason: data.reason ?? null },
        },
      },
    });
    if (!full) return record(String(externalId));
    return {
      webhookId: `hodle_${data.eventId ?? `${disputeId}_${event}`}`,
      eventType: 'payment.refunded',
      entityId: String(externalId),
      rail: RAILS.HODLE,
      payload: rawPayload,
    };
  }
}
