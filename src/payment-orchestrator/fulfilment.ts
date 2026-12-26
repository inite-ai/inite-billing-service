import type { Logger } from '@nestjs/common';
import type { PrismaService } from '../common/services/prisma.service';
import type { PaymentRailAdapter } from '../common/interfaces/payment-rail-adapter.interface';
import type { OutboxService } from '../outbox/outbox.service';
import type { AffiliatesService } from '../affiliates/affiliates.service';
import type { FunnelService } from '../funnel/funnel.service';
import type { CreditsService } from '../credits/credits.service';

/**
 * Interactive-transaction budget for the deep payment-fulfilment chain
 * (payment → order → subscription → entitlements → credits → commissions).
 * Prisma's 5s default is too tight now that credits and commissions run inside
 * the same transaction under load; give the chain headroom while still bounding
 * a stuck transaction. maxWait bounds how long we queue for a pool connection.
 */
export const FULFILMENT_TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const;

/**
 * What a part of the fulfilment chain may use of the orchestrator: what the
 * orchestrator was given, and the steps that stay methods of the service.
 *
 * The parts (attempts, order-settlement, subscription-payment,
 * provider-renewals, subscription-ending, order-credits, order-commissions)
 * are functions that take this first. A step listed here is called through
 * the service and not from one part straight into another, so whoever
 * replaces that method on the service (a test does) replaces it for the whole
 * chain, as when the chain was one class.
 *
 * `PaymentOrchestratorService` builds it per call from its own fields
 * (`fulfilment()`); nothing else does.
 */
export interface Fulfilment {
  prisma: PrismaService;
  outbox: OutboxService;
  logger: Logger;
  credits: CreditsService;
  affiliates: AffiliatesService;
  funnel: FunnelService;
  getAdapter(rail: string): PaymentRailAdapter;
  handleOrderPaid(orderId: string, tx: any, paidBy?: any): Promise<void>;
  handleOrderRefunded(orderId: string, tx: any): Promise<void>;
  handleOrderFailed(orderId: string, tx: any): Promise<void>;
  handleAffiliateCommission(order: any, tx: any): Promise<void>;
  extractProviderSubscriptionLinkage(intent: any): {
    providerSubscriptionId: string | null;
    rail: string | null;
  };
  revokeSubscriptionEntitlements(subscriptionId: string, tx: any): Promise<void>;
  endSubscription(
    subscriptionId: string,
    reason: 'promo_expired' | 'cancelled_at_period_end' | 'grace_period_exhausted',
    tx?: any,
  ): Promise<void>;
}

/** What subscription-changes.ts takes of it. */
export function changeDeps(host: Fulfilment) {
  return { outbox: host.outbox, logger: host.logger };
}
