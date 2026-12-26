import type { Prisma } from '@prisma/client';
import {
  Injectable,
  Logger,
  NotFoundException,
  Inject,
  forwardRef,
  Optional,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '../common/services/prisma.service';
import {
  IntentStatusResult,
  PaymentRailAdapter,
} from '../common/interfaces/payment-rail-adapter.interface';
import { ConnectorRegistry } from '../common/connectors/connector-registry.service';
import { Connector } from '../common/connectors/connector.interface';
import { lockPaymentPath } from './lock-order';
import { subscriptionOfOrder } from './subscription-links';
import { reconcileAmount } from '../workers/reconcile-amount';
import { isValidTransition, IntentStatus } from '../common/types/payment-state.types';
import { OutboxService } from '../outbox/outbox.service';
import { AffiliatesService } from '../affiliates/affiliates.service';
import { FunnelService } from '../funnel/funnel.service';
import { CreditsService } from '../credits/credits.service';
import { applyPlanChangeNow } from './subscription-changes';
import { applyAttemptToOrder, keepUnapplied } from './attempts';
import { FULFILMENT_TX_OPTIONS, type Fulfilment } from './fulfilment';
import * as rules from './fulfilment-rules';
import * as commissions from './order-commissions';
import * as settlement from './order-settlement';
import * as renewals from './provider-renewals';
import type { SubscriptionEventType } from './provider-renewals';
import * as ending from './subscription-ending';

export { SUBSCRIPTION_EVENT_TYPES, isSubscriptionEvent } from './provider-renewals';
export type { SubscriptionEventType } from './provider-renewals';

/**
 * The payment state machine: the rail adapters, and every transition of a
 * payment attempt (`applyStateTransition`, `settleLate`,
 * `syncIntentWithProvider`), each in one transaction with the path locked.
 *
 * What a transition then does is in the parts beside this file, which run in
 * the transaction they are handed and never open one for a step of the chain:
 *
 * - `attempts`             an attempt's new state and its order; unapplied money
 * - `order-settlement`     an order paid, refunded, failed or expired
 * - `subscription-payment` a paid subscription order
 * - `provider-renewals`    a provider's subscription events and renewal charges
 * - `subscription-ending`  entitlements revoked, a subscription ended, a refunded period
 * - `order-credits`, `order-commissions`  the credits and the commissions of an order
 * - `fulfilment-rules`     entitlement keys and provider linkage, without a database
 *
 * The parts are functions that take a `Fulfilment` (fulfilment.ts): this
 * service's own collaborators, and the steps that stay methods here.
 */
@Injectable()
export class PaymentOrchestratorService implements OnModuleInit {
  private readonly logger = new Logger(PaymentOrchestratorService.name);
  private adapters: Map<string, PaymentRailAdapter> = new Map();

  constructor(
    private readonly prisma: PrismaService,
    private readonly outboxService: OutboxService,
    @Inject(forwardRef(() => AffiliatesService))
    private readonly affiliatesService: AffiliatesService,
    @Inject(forwardRef(() => FunnelService))
    private readonly funnelService: FunnelService,
    @Inject(forwardRef(() => CreditsService))
    private readonly creditsService: CreditsService,
    @Optional() private readonly connectorRegistry?: ConnectorRegistry,
  ) {}

  /**
   * Populate the adapter map from the auto-discovered ConnectorRegistry at boot.
   * This replaces the old hand-maintained registration block in main.ts — adding
   * a rail no longer means editing bootstrap wiring. The registry's onModuleInit
   * (in an imported module) runs first, so discovery is complete here. Tests that
   * call registerAdapter directly still override by rail.
   */
  onModuleInit(): void {
    if (!this.connectorRegistry) return;
    for (const connector of this.connectorRegistry.all()) {
      this.registerAdapter(connector);
    }
  }

  registerAdapter(adapter: PaymentRailAdapter) {
    this.adapters.set(adapter.rail(), adapter);
    this.logger.log(`Registered payment rail adapter: ${adapter.rail()}`);
  }

  getAdapter(rail: string): PaymentRailAdapter {
    // Explicitly-registered adapters (tests, main.ts) win; otherwise fall back
    // to the auto-discovered ConnectorRegistry (the single source going forward).
    const adapter = this.adapters.get(rail) ?? this.connectorRegistry?.get(rail);
    if (!adapter) {
      throw new NotFoundException(`Payment rail adapter not found: ${rail}`);
    }
    return adapter;
  }

  /**
   * Best-effort provider-side subscription cancel, shared by the user and admin
   * cancel flows. Returns false (and logs) when the rail can't cancel
   * programmatically (IAP — the user cancels in the store) or isn't wired, so
   * the caller can still update its own state. Throws if the provider call
   * itself fails, so a "cancelled" that didn't stop billing is never silent.
   */
  async cancelProviderSubscription(subscription: any, atPeriodEnd: boolean): Promise<boolean> {
    const rail = subscription?.rail;
    const providerSubscriptionId = subscription?.providerSubscriptionId;
    if (!rail || !providerSubscriptionId) return false;

    let connector: Connector;
    try {
      connector = this.getAdapter(rail) as Connector;
    } catch {
      this.logger.warn(
        `No connector for rail ${rail} — subscription ${subscription.id} cancelled in DB only`,
      );
      return false;
    }

    if (!connector.capabilities?.().supportsCancel || !connector.cancelSubscription) {
      this.logger.warn(
        `Rail ${rail} has no programmatic cancel — subscription ${subscription.id} cancelled in DB only`,
      );
      return false;
    }

    await connector.cancelSubscription({ providerSubscriptionId, atPeriodEnd });
    this.logger.log(
      `Provider subscription ${providerSubscriptionId} cancelled (${rail}, atPeriodEnd=${atPeriodEnd})`,
    );
    return true;
  }

  /**
   * Ask the provider where a live payment stands and apply the answer — the
   * same decision a webhook leads to, reached without one.
   *
   * For rails whose webhook may be missing or late (lava.top), and for the
   * checkout page asking "has it gone through?" when the customer comes back.
   * The rules are the webhook processor's: the provider's status is re-read,
   * a "paid" without evidence of the right amount is refused, and only a
   * valid transition is applied — which the intent row lock makes safe to race
   * against a webhook arriving at the same moment.
   */
  async syncIntentWithProvider(
    paymentIntentId: string,
  ): Promise<{ status: IntentStatus; changed: boolean }> {
    const intent = await this.prisma.paymentIntent.findUnique({
      where: { id: paymentIntentId },
      include: { order: true },
    });
    if (!intent) throw new NotFoundException(`Payment intent not found: ${paymentIntentId}`);
    const current = intent.status as IntentStatus;
    if (!['created', 'opened'].includes(current) || !intent.providerIntentId) {
      return { status: current, changed: false };
    }

    const adapter = this.getAdapter(intent.rail);
    const result = await adapter.getIntentStatus(intent.providerIntentId);
    let next = result.status as IntentStatus;
    if (next === 'paid') {
      const rec = reconcileAmount(intent.order, result);
      if (!rec.ok) {
        this.logger.warn(
          `Provider reports ${intent.id} paid but reconciliation failed (${rec.reason}); marking failed`,
        );
        next = 'failed';
      }
    }
    if (next === current || next === 'created' || !isValidTransition(current, next)) {
      return { status: current, changed: false };
    }

    await this.applyStateTransition(intent.id, next, result.providerData);
    return { status: next, changed: true };
  }

  /**
   * Apply state transition to payment intent and related entities
   * Ensures idempotency - if already in target state, does nothing
   */
  async applyStateTransition(
    paymentIntentId: string,
    newStatus: IntentStatus,
    providerData?: Record<string, any>,
    /**
     * Run inside the transaction, once the intent has changed state: for a
     * row that must exist exactly when the transition does (an operator's
     * refund is recorded this way). Not run when the intent was already in
     * the state asked for. Throwing rolls the transition back.
     */
    withinTransition?: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<void> {
    return this.prisma.$transaction(async (tx) => {
      // Serialize transitions on this intent before reading it. The idempotency
      // check below is read-then-write, and at Read Committed two concurrent
      // deliveries of the same webhook — a provider retry racing the original,
      // or two workers on one queue — both read `created`, both pass the check,
      // and both run the full fulfilment chain: two invoices, two credit
      // grants, two entitlements, two commissions, two events. The lock makes
      // the loser wait and re-read the state the winner committed, where the
      // idempotency check finally does its job.
      //
      // Subscription, order, intent, always in that order: a renewal event and
      // a payment of the same subscription must not wait for each other.
      await lockPaymentPath(tx, paymentIntentId);

      const intent = await tx.paymentIntent.findUnique({
        where: { id: paymentIntentId },
        include: { order: { include: { price: { include: { product: true } } } } },
      });

      if (!intent) {
        throw new NotFoundException(`Payment intent not found: ${paymentIntentId}`);
      }

      // Idempotency check: if already in target state, do nothing
      if (intent.status === newStatus) {
        this.logger.debug(
          `Payment intent ${paymentIntentId} already in state ${newStatus}, skipping`,
        );
        return;
      }

      // Validate transition
      if (!isValidTransition(intent.status as IntentStatus, newStatus)) {
        throw new Error(`Invalid state transition: ${intent.status} -> ${newStatus}`);
      }

      // Update payment intent
      await tx.paymentIntent.update({
        where: { id: paymentIntentId },
        data: {
          status: newStatus,
          snapshot: (providerData || intent.snapshot) as any,
          updatedAt: new Date(),
        },
      });
      if (withinTransition) await withinTransition(tx);

      await applyAttemptToOrder(this.fulfilment(), tx, intent, newStatus, providerData);

      // Emit outbox events
      await this.outboxService.emit(
        'billing.payment.status_changed',
        {
          payment_intent_id: paymentIntentId,
          order_id: intent.orderId,
          status: newStatus,
          previous_status: intent.status,
        },
        { serviceId: intent.order.price?.product?.serviceId ?? null, tx: tx },
      );

      // Track funnel events based on status transitions
      const product = intent.order.price?.product;
      const funnelBase = {
        userId: intent.order.userId,
        orderId: intent.orderId,
        productId: product?.id,
        serviceId: product?.serviceId ?? undefined,
        amount: Number(intent.order.amount),
        currency: intent.order.currency,
      };

      if (newStatus === 'opened') {
        this.funnelService.track({
          ...funnelBase,
          eventType: 'payment_pending',
          stage: 'payment',
        });
      } else if (newStatus === 'paid') {
        this.funnelService.track({
          ...funnelBase,
          eventType: 'payment_completed',
          stage: 'conversion',
        });
      } else if (newStatus === 'failed' || newStatus === 'expired') {
        this.funnelService.track({
          ...funnelBase,
          eventType: 'payment_failed',
          stage: 'churned',
        });
      }
    }, FULFILMENT_TX_OPTIONS);
  }

  /**
   * A provider says an attempt we had closed (`expired`, `failed`) is paid.
   *
   * The only way out of those two states. The amount and the currency are
   * checked as for any payment. An order that can still be paid is paid, once,
   * through the same fulfilment; anything else keeps the money as unapplied.
   */
  async settleLate(
    paymentIntentId: string,
    result: Pick<
      IntentStatusResult,
      'status' | 'amount' | 'currency' | 'amountVerifiedByAdapter' | 'providerData'
    >,
  ): Promise<void> {
    if (result.status !== 'paid') return;
    await this.prisma.$transaction(async (tx) => {
      await lockPaymentPath(tx, paymentIntentId);
      const intent: any = await tx.paymentIntent.findUnique({
        where: { id: paymentIntentId },
        include: { order: { include: { price: { include: { product: true } } } } },
      });
      if (!intent) throw new NotFoundException(`Payment intent not found: ${paymentIntentId}`);
      // Someone settled it while we waited for the lock.
      if (intent.status !== 'expired' && intent.status !== 'failed') return;

      const rec = reconcileAmount(intent.order, result);
      if (!rec.ok) {
        await keepUnapplied(this.fulfilment(), tx, intent, rec.reason!, {
          amount: result.amount,
          currency: result.currency?.toUpperCase(),
        });
        return;
      }
      await tx.paymentIntent.update({
        where: { id: intent.id },
        data: {
          status: 'paid',
          snapshot: (result.providerData || intent.snapshot) as any,
          updatedAt: new Date(),
        },
      });
      await applyAttemptToOrder(this.fulfilment(), tx, intent, 'paid', result.providerData);
      await this.outboxService.emit(
        'billing.payment.status_changed',
        {
          payment_intent_id: intent.id,
          order_id: intent.orderId,
          status: 'paid',
          previous_status: intent.status,
        },
        { serviceId: intent.order.price?.product?.serviceId ?? null, tx },
      );
    }, FULFILMENT_TX_OPTIONS);
  }

  /** Ask a provider about an attempt we closed; settle it if the money came. */
  async recheckClosedIntent(paymentIntentId: string): Promise<boolean> {
    const intent = await this.prisma.paymentIntent.findUnique({ where: { id: paymentIntentId } });
    if (!intent?.providerIntentId || !['expired', 'failed'].includes(intent.status)) return false;
    const result = await this.getAdapter(intent.rail).getIntentStatus(intent.providerIntentId);
    if (result.status !== 'paid') return false;
    await this.settleLate(intent.id, result);
    return true;
  }

  private changeDeps() {
    return { outbox: this.outboxService, logger: this.logger };
  }

  /**
   * Move a live subscription onto another price now, with no payment: a plan
   * change during a no-card trial, or one whose prorated difference is zero.
   * Entitlements move with it; a paid change comes through handleOrderPaid.
   */
  async changePlanWithoutPayment(subscriptionId: string, toPrice: any): Promise<boolean> {
    return this.prisma.$transaction(
      (tx) => applyPlanChangeNow(this.changeDeps(), tx, { subscriptionId, toPrice }),
      FULFILMENT_TX_OPTIONS,
    );
  }

  /**
   * What the parts of the chain use of this service (fulfilment.ts). Built per
   * call from the fields as they are at that moment.
   */
  private fulfilment(): Fulfilment {
    return {
      prisma: this.prisma,
      outbox: this.outboxService,
      logger: this.logger,
      credits: this.creditsService,
      affiliates: this.affiliatesService,
      funnel: this.funnelService,
      getAdapter: (rail) => this.getAdapter(rail),
      handleOrderPaid: (orderId, tx, paidBy) => this.handleOrderPaid(orderId, tx, paidBy),
      handleOrderRefunded: (orderId, tx) => this.handleOrderRefunded(orderId, tx),
      handleOrderFailed: (orderId, tx) => this.handleOrderFailed(orderId, tx),
      handleAffiliateCommission: (order, tx) => this.handleAffiliateCommission(order, tx),
      extractProviderSubscriptionLinkage: (intent) =>
        this.extractProviderSubscriptionLinkage(intent),
      revokeSubscriptionEntitlements: (subscriptionId, tx) =>
        this.revokeSubscriptionEntitlements(subscriptionId, tx),
      endSubscription: (subscriptionId, reason, tx) =>
        this.endSubscription(subscriptionId, reason, tx),
    };
  }

  /** `paidBy` is the attempt whose money this is: the rail and its links come from it. */
  private async handleOrderPaid(orderId: string, tx: any, paidBy?: any): Promise<void> {
    return settlement.handleOrderPaid(this.fulfilment(), orderId, tx, paidBy);
  }

  private async handleOrderRefunded(orderId: string, tx: any): Promise<void> {
    return settlement.handleOrderRefunded(this.fulfilment(), orderId, tx);
  }

  private async handleOrderFailed(orderId: string, tx: any): Promise<void> {
    return settlement.handleOrderFailed(this.fulfilment(), orderId, tx);
  }

  /**
   * Handle a subscription lifecycle event delivered via provider webhook —
   * renewal, renewal failure, or cancellation (provider-renewals.ts).
   */
  async handleSubscriptionEvent(
    rail: string,
    eventType: SubscriptionEventType,
    providerSubscriptionId: string,
    providerData: Record<string, any>,
  ): Promise<void> {
    return renewals.handleSubscriptionEvent(
      this.fulfilment(),
      rail,
      eventType,
      providerSubscriptionId,
      providerData,
    );
  }

  /**
   * Revoke all active entitlements that were granted by a specific subscription.
   * Used by the expirer cron and provider-cancellation handler.
   */
  async revokeSubscriptionEntitlements(subscriptionId: string, tx: any): Promise<void> {
    return ending.revokeSubscriptionEntitlements(this.fulfilment(), subscriptionId, tx);
  }

  /**
   * Mark a subscription as ended (period over, no more renewals coming) and
   * revoke its entitlements. Called by the expirer cron.
   */
  async endSubscription(
    subscriptionId: string,
    reason: 'promo_expired' | 'cancelled_at_period_end' | 'grace_period_exhausted',
    tx?: any,
  ): Promise<void> {
    return ending.endSubscription(this.fulfilment(), subscriptionId, reason, tx);
  }

  /** Provider subscription ID + rail of a PaymentIntent (fulfilment-rules.ts). */
  private extractProviderSubscriptionLinkage(intent: any): {
    providerSubscriptionId: string | null;
    rail: string | null;
  } {
    return rules.extractProviderSubscriptionLinkage(intent);
  }

  /** The affiliate commission of a paid order (order-commissions.ts). */
  private async handleAffiliateCommission(order: any, tx: any): Promise<void> {
    return commissions.handleAffiliateCommission(this.fulfilment(), order, tx);
  }

  /** The subscription an order paid for, for a caller about to refund it. */
  async subscriptionPaidBy(order: any): Promise<any | null> {
    return subscriptionOfOrder(this.prisma, order);
  }
}
