import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../common/services/prisma.service';
import { PaymentOrchestratorService } from '../payment-orchestrator/payment-orchestrator.service';
import { RiskService } from '../risk/risk.service';
import { noteForOperator } from '../common/operator-items';
import { reconcileAmount } from '../payment-orchestrator/reconcile-amount';
import { isSubscriptionEvent } from '../payment-orchestrator/payment-orchestrator.service';
import { UNMATCHED_TRANSFER_EVENT } from '../adapters/crypto/crypto.adapter';
import { LAVA_UNMATCHED_EVENT } from '../adapters/lava/lava.adapter';
import { HODLE_UNMATCHED_EVENT } from '../adapters/hodle/hodle.adapter';
import { WEBHOOKS_QUEUE, WebhookJobData } from '../webhooks/webhook-queue';
import { isRequestId, requestContext } from '../common/request-context';
import { metrics } from '../metrics/metrics';

/**
 * Events a rail records for an admin rather than settles: money or a refund
 * that matched no order. There is no intent to look up, so the payment path
 * would only fail them.
 */
const RECORD_ONLY_EVENTS = new Set([
  UNMATCHED_TRANSFER_EVENT,
  LAVA_UNMATCHED_EVENT,
  HODLE_UNMATCHED_EVENT,
]);

/**
 * How long a worker may hold a webhook before another may take it over. Long
 * enough that the fulfilment chain (payment → order → subscription →
 * entitlements → credits → commissions, budgeted at 30s) never loses its claim
 * mid-flight; short enough that a killed worker does not strand the event.
 */
const PROCESSING_LEASE_MS = 5 * 60 * 1000;

@Processor(WEBHOOKS_QUEUE, {
  concurrency: 5,
})
export class WebhookProcessor extends WorkerHost {
  private readonly logger = new Logger(WebhookProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentOrchestrator: PaymentOrchestratorService,
    @Optional() private readonly riskService?: RiskService,
  ) {
    super();
  }

  /**
   * The job runs under the id of the request that queued it, so its log
   * lines are found by the `X-Request-Id` the provider's delivery was
   * answered with.
   */
  async process(job: Job<WebhookJobData>): Promise<void> {
    const requestId = job.data.requestId;
    if (!isRequestId(requestId)) return this.handle(job);
    return requestContext.run({ requestId }, () => this.handle(job));
  }

  @OnWorkerEvent('completed')
  onCompleted(job: Job<WebhookJobData>): void {
    metrics.webhookJobs.inc({ rail: job.data?.rail, outcome: 'completed' });
  }

  /** Every failed attempt, including the ones the queue will retry. */
  @OnWorkerEvent('failed')
  onFailed(job: Job<WebhookJobData> | undefined): void {
    metrics.webhookJobs.inc({ rail: job?.data?.rail, outcome: 'failed' });
  }

  private async handle(job: Job<WebhookJobData>): Promise<void> {
    const { rail, webhookId } = job.data;

    this.logger.log(`Processing webhook: ${rail}/${webhookId}`);

    // Lock webhook event
    const webhookEvent = await this.prisma.webhookEvent.findUnique({
      where: {
        rail_webhookId: {
          rail,
          webhookId,
        },
      },
    });

    if (!webhookEvent) {
      throw new Error(`Webhook event not found: ${rail}/${webhookId}`);
    }

    if (webhookEvent.status === 'processed') {
      this.logger.debug(`Webhook already processed: ${rail}/${webhookId}`);
      return;
    }

    // Claim the event exclusively, or leave it to whoever holds it.
    //
    // The previous version allowed `processing` in the claim, so two workers
    // that read the row at the same time both matched and both proceeded to
    // fulfil the payment. The stuck-recovery check that was supposed to guard
    // it ran as a separate read beforehand, which is exactly the window the
    // race lives in.
    //
    // This is one statement: take it if nobody has it, or take it over if the
    // holder's lease has expired. `processedAt` doubles as the lease stamp —
    // the recovery path already read it as "last activity" — so the winner's
    // write moves the deadline and the loser's identical claim matches zero
    // rows.
    const leaseExpiry = new Date(Date.now() - PROCESSING_LEASE_MS);
    const claimed = await this.prisma.webhookEvent.updateMany({
      where: {
        id: webhookEvent.id,
        OR: [
          { status: { in: ['received', 'failed'] } },
          { status: 'processing', processedAt: { lt: leaseExpiry } },
          // A row claimed before this deploy has no lease stamp at all; fall
          // back to when it arrived so it cannot be stranded forever.
          { status: 'processing', processedAt: null, receivedAt: { lt: leaseExpiry } },
        ],
      },
      data: { status: 'processing', processedAt: new Date() },
    });
    if (claimed.count === 0) {
      this.logger.debug(`Webhook held by another worker: ${rail}/${webhookId}`);
      return;
    }
    if (webhookEvent.status === 'processing') {
      this.logger.warn(`Recovered stuck webhook: ${rail}/${webhookId}`);
    }

    try {
      // Get adapter
      const adapter = this.paymentOrchestrator.getAdapter(rail);

      // A crypto transfer no invoice claims (kept as a CryptoTransfer for an
      // admin), or a lava.top refund that matches no sale: recorded, not settled.
      if (RECORD_ONLY_EVENTS.has(webhookEvent.eventType)) {
        await this.prisma.webhookEvent.update({
          where: { id: webhookEvent.id },
          data: { status: 'processed', processedAt: new Date() },
        });
        this.logger.log(
          `Recorded without settling: ${rail}/${webhookId} (${webhookEvent.eventType})`,
        );
        return;
      }

      // Subscription lifecycle events are anchored to the provider's
      // *subscription* ID, not a PaymentIntent, so they go to the subscription
      // handler rather than the charge lookup (which would match nothing: each
      // renewal carries a new charge id, and an expiry carries none at all).
      //
      // The set used to be three entries long while the rails emit ten. The
      // other seven — expired, on_hold, grace_period, recovered, restarted,
      // created, updated — took the payment path, failed to match, and were
      // retried until abandoned.
      if (isSubscriptionEvent(webhookEvent.eventType)) {
        await this.paymentOrchestrator.handleSubscriptionEvent(
          rail,
          webhookEvent.eventType,
          webhookEvent.entityId,
          (webhookEvent.payload as Record<string, any>) || {},
        );
        await this.prisma.webhookEvent.update({
          where: { id: webhookEvent.id },
          data: { status: 'processed', processedAt: new Date() },
        });
        this.logger.log(
          `Subscription event processed: ${rail}/${webhookId} (${webhookEvent.eventType})`,
        );
        return;
      }

      // Re-fetch the authoritative status from the provider for every rail
      // (never trust the webhook body's amount/status — see the validation
      // below), then reconcile against the stored order.
      const statusResult = await adapter.getIntentStatus(webhookEvent.entityId);

      // Find payment intent by provider intent ID
      const paymentIntent = await this.prisma.paymentIntent.findFirst({
        where: {
          providerIntentId: webhookEvent.entityId,
          rail,
        },
        include: { order: true },
      });

      if (!paymentIntent) {
        this.logger.warn(`Payment intent not found for provider ID: ${webhookEvent.entityId}`);
        await this.prisma.webhookEvent.update({
          where: { id: webhookEvent.id },
          data: {
            status: 'failed',
            lastError: 'Payment intent not found',
            attempts: webhookEvent.attempts + 1,
          },
        });
        await this.surface(webhookEvent, 'Payment intent not found');
        return;
      }

      // Money for an attempt we had closed. The transition used to throw, the
      // event was retried until it was abandoned, and the money was nowhere.
      if (
        statusResult.status === 'paid' &&
        (paymentIntent.status === 'expired' || paymentIntent.status === 'failed')
      ) {
        await this.paymentOrchestrator.settleLate(paymentIntent.id, statusResult);
        await this.prisma.webhookEvent.update({
          where: { id: webhookEvent.id },
          data: { status: 'processed', processedAt: new Date() },
        });
        return;
      }

      let finalStatus = statusResult.status as any;

      if (finalStatus === 'paid') {
        // Reconcile against the adapter's NORMALIZED amount/currency (major
        // units). The previous check read raw provider fields
        // (amount/amountTotal.amount/total_amount) that don't exist under those
        // names and mixed cents with dollars, so provider(cents) < order(dollars)
        // was always false and underpayments were never caught.
        const rec = reconcileAmount(paymentIntent.order, statusResult);
        if (!rec.ok) {
          this.logger.warn(
            `Reconciliation ${rec.reason} for intent ${paymentIntent.id}: ` +
              `provider=${statusResult.amount} ${statusResult.currency ?? ''}, ` +
              `order=${paymentIntent.order.amount} ${paymentIntent.order.currency}`,
          );
          finalStatus = 'failed';
        } else if (!rec.reconciled) {
          this.logger.warn(
            `Paid webhook for intent ${paymentIntent.id} on rail ${rail} was not ` +
              `amount-reconciled: adapter supplied no normalized amount`,
          );
        }
      }

      // Apply state transition
      await this.paymentOrchestrator.applyStateTransition(
        paymentIntent.id,
        finalStatus,
        statusResult.providerData,
      );

      // Risk signals (fire-and-forget — must never fail webhook processing)
      if (this.riskService && paymentIntent.orderId) {
        if (finalStatus === 'failed') {
          void this.riskService
            .recordPaymentFailure(paymentIntent.orderId)
            .catch((err: any) => this.logger.warn(`Risk failure record error: ${err.message}`));
        } else if (finalStatus === 'paid') {
          void this.riskService
            .recordPaidWhileFlagged(paymentIntent.orderId)
            .catch((err: any) => this.logger.warn(`Risk paid-while-flagged error: ${err.message}`));
        }
      }

      // Mark as processed
      await this.prisma.webhookEvent.update({
        where: { id: webhookEvent.id },
        data: {
          status: 'processed',
          processedAt: new Date(),
        },
      });

      this.logger.log(`Webhook processed successfully: ${rail}/${webhookId}`);
    } catch (error: any) {
      this.logger.error(
        `Error processing webhook ${rail}/${webhookId}: ${error.message}`,
        error.stack,
      );

      await this.prisma.webhookEvent.update({
        where: { id: webhookEvent.id },
        data: {
          status: 'failed',
          lastError: error.message,
          attempts: webhookEvent.attempts + 1,
        },
      });
      // The queue runs the job again (WEBHOOK_JOB_OPTIONS), and the claim
      // above takes a `failed` row, so a person is told only when the queue
      // has no attempt left.
      if (isLastAttempt(job)) await this.surface(webhookEvent, error.message);

      throw error;
    }
  }

  /**
   * A webhook the queue has given up on, or one that matched no payment. The
   * recovery sweep queues it again for a few hours (FAILED_RETRY_FOR_MS);
   * after that it stays failed unless the provider sends it again. A person
   * is told, once per event.
   */
  private async surface(
    event: { rail: string; webhookId: string; eventType: string; entityId: string },
    error: string,
  ) {
    await noteForOperator(this.prisma, {
      kind: 'webhook_failed',
      key: `${event.rail}:${event.webhookId}`,
      detail: {
        rail: event.rail,
        webhookId: event.webhookId,
        eventType: event.eventType,
        entityId: event.entityId,
        error: String(error).slice(0, 500),
      },
    }).catch((e: any) =>
      this.logger.error(`Could not record failed webhook ${event.webhookId}: ${e?.message}`),
    );
  }
}

/** Whether the queue will not run this job again if it fails now. */
function isLastAttempt(job: Job): boolean {
  return (job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1);
}
