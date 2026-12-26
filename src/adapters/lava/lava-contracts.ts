import { Logger } from '@nestjs/common';
import { RenewalEvidence } from '../../common/connectors/connector.interface';
import { RAILS } from '../../common/connectors/rail';
import { IntentStatusResult } from '../../common/interfaces/payment-rail-adapter.interface';
import { PrismaService } from '../../common/services/prisma.service';
import { LavaApi, STATUS, normaliseStatus } from './lava-api';

/**
 * Reading a lava.top contract after it was opened: where a payment stands,
 * what a subscription's first contract says about renewal and cancellation,
 * and cancelling a subscription there.
 */
export class LavaContracts {
  constructor(
    private readonly prisma: PrismaService,
    private readonly api: LavaApi,
    private readonly logger: Logger,
  ) {}

  /**
   * Where a lava.top contract stands, with the amount it settled — the
   * processor refuses to mark anything paid without one, and the adapter
   * used to report none, so even a correctly read payment would have been
   * failed.
   *
   * A refund or chargeback lava.top told us about (recorded on the intent by
   * {@link handleWebhook}) is reported as refunded: lava.top's contract
   * status does not change for one.
   */
  async getIntentStatus(providerIntentId: string): Promise<IntentStatusResult> {
    const config = await this.api.getConfig();

    const intent = await this.prisma.paymentIntent.findFirst({
      where: { providerIntentId, rail: RAILS.LAVA },
    });
    const snapshot = (intent?.snapshot as Record<string, any>) || {};
    if (snapshot.lavaRefund && snapshot.lavaRefund.full !== false) {
      return {
        status: 'refunded',
        metadata: { lava_event: snapshot.lavaRefund.eventType },
        providerData: snapshot,
      };
    }

    const invoice = await this.api.call(
      config,
      `/api/v2/invoices/${encodeURIComponent(providerIntentId)}`,
    );
    const raw = normaliseStatus(invoice?.status);
    const status = STATUS[raw] ?? 'created';

    const receipt = invoice?.receipt ?? {};
    const settled = typeof receipt.amount === 'number' ? receipt.amount : undefined;
    // A converted price was charged in dollars: having received at least the
    // dollars it was converted to, the order's own amount is what was paid —
    // stated in the order's currency, which is what the processor compares.
    const fx = snapshot.fx;
    const settledFx =
      fx &&
      settled !== undefined &&
      String(receipt.currency ?? fx.to).toUpperCase() === fx.to &&
      settled >= Number(fx.charged) - 0.005
        ? { amount: Number(fx.amount), currency: String(fx.from) }
        : null;
    return {
      status,
      ...(status === 'paid' && settled !== undefined
        ? (settledFx ?? { amount: settled, currency: receipt.currency })
        : {}),
      metadata: {
        lava_status: invoice?.status,
        lava_type: invoice?.type,
        lava_subscription_status: invoice?.subscriptionStatus ?? null,
      },
      providerData: { ...snapshot, lavaInvoice: invoice },
    };
  }

  /**
   * A subscription's state, read from lava.top instead of waiting for a
   * webhook. The first contract of a subscription reports whether it is
   * active and until when it is paid; a paid-until date past our period end
   * is a renewal, a cancelled or failed status the matching event.
   */
  async syncSubscription(subscription: {
    providerSubscriptionId: string;
    currentPeriodEnd: Date;
    status: string;
  }): Promise<
    'subscription.renewed' | 'subscription.renewal_failed' | 'subscription.cancelled' | null
  > {
    const config = await this.api.getConfig();
    const invoice = await this.api.call(
      config,
      `/api/v2/invoices/${encodeURIComponent(subscription.providerSubscriptionId)}`,
    );
    const state = String(invoice?.subscriptionStatus ?? '').toUpperCase();
    if (state === 'CANCELLED') return 'subscription.cancelled';
    if (state === 'FAILED')
      return subscription.status === 'past_due' ? null : 'subscription.renewal_failed';
    if (state !== 'ACTIVE') return null;

    const paidUntil = invoice?.subscriptionDetails?.expiredAt
      ? new Date(invoice.subscriptionDetails.expiredAt)
      : null;
    // An hour of slack: lava.top's date and ours are computed separately and
    // the same period should not read as a renewal.
    if (
      paidUntil &&
      paidUntil.getTime() > subscription.currentPeriodEnd.getTime() + 60 * 60 * 1000
    ) {
      return 'subscription.renewed';
    }
    return null;
  }

  /**
   * The renewal's identity is the paid-until date of the subscription's first
   * contract: the webhook names a contract, the poll names none, and this is
   * what both can read. The webhook's own contract is checked (completed, and
   * of this subscription) and is where the charged amount comes from; without
   * one it is the amount the subscription's offer charges.
   */
  async readRenewal({
    providerSubscriptionId,
    payload,
  }: {
    providerSubscriptionId: string;
    currentPeriodEnd: Date;
    payload: Record<string, any>;
  }): Promise<RenewalEvidence | null> {
    const config = await this.api.getConfig();
    const path = (id: string) => `/api/v2/invoices/${encodeURIComponent(id)}`;
    const first = await this.api.call(config, path(providerSubscriptionId));
    const expiredAt = first?.subscriptionDetails?.expiredAt;
    const paidUntil = expiredAt ? new Date(expiredAt) : null;
    if (!paidUntil || Number.isNaN(paidUntil.getTime())) {
      throw new Error(`lava.top names no paid-until date for ${providerSubscriptionId}`);
    }

    const contractId = payload?.contractId ? String(payload.contractId) : null;
    let receipt = first?.receipt;
    let chargedAt: Date | undefined;
    if (contractId && contractId !== providerSubscriptionId) {
      const contract = await this.api.call(config, path(contractId));
      if (contract?.parentInvoice?.id !== providerSubscriptionId) {
        throw new Error(`lava.top contract ${contractId} is not of ${providerSubscriptionId}`);
      }
      if (STATUS[normaliseStatus(contract?.status)] !== 'paid') {
        throw new Error(`lava.top contract ${contractId} is ${contract?.status}, not completed`);
      }
      receipt = contract.receipt;
      const at = contract.datetime ? new Date(contract.datetime) : null;
      if (at && !Number.isNaN(at.getTime())) chargedAt = at;
    }
    return {
      chargeId: `lava_${providerSubscriptionId}_${paidUntil.toISOString()}`,
      ...(contractId ? { aliases: [contractId], named: true } : {}),
      ...(chargedAt ? { chargedAt } : {}),
      ...(receipt?.amount != null && receipt?.currency
        ? { amount: String(receipt.amount), currency: String(receipt.currency).toUpperCase() }
        : {}),
      periodEnd: paidUntil,
    };
  }

  /**
   * Cancel a lava.top subscription, so it stops charging — cancelling only
   * our record left the customer paying for access they no longer had.
   * lava.top identifies it by the first contract and the buyer's email.
   */
  async cancelSubscription(input: {
    providerSubscriptionId: string;
    atPeriodEnd?: boolean;
  }): Promise<{ cancelled: boolean }> {
    const config = await this.api.getConfig();
    const intent = await this.prisma.paymentIntent.findFirst({
      where: { providerIntentId: input.providerSubscriptionId, rail: RAILS.LAVA },
    });
    const snapshot = (intent?.snapshot as Record<string, any>) || {};
    const email = snapshot.buyerEmail || snapshot.lavaInvoice?.buyer?.email;
    if (!email) {
      this.logger.warn(`No buyer email for lava.top subscription ${input.providerSubscriptionId}`);
      return { cancelled: false };
    }
    const query = new URLSearchParams({ contractId: input.providerSubscriptionId, email });
    try {
      await this.api.call(config, `/api/v1/subscriptions?${query}`, { method: 'DELETE' });
      return { cancelled: true };
    } catch (error: any) {
      // Already cancelled on lava.top's side is the outcome we wanted.
      if (error.status === 404) return { cancelled: true };
      throw error;
    }
  }
}
