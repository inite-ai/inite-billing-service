import { Injectable, Logger } from '@nestjs/common';
import {
  Connector,
  ConnectorCapabilities,
  RegisterConnector,
  RenewalEvidence,
  WebhookVerifyInput,
} from '../../common/connectors/connector.interface';
import { safeTimingSafeEqual } from '../../common/connectors/webhook-verify.util';
import {
  Quote,
  QuoteInput,
  QuoteProvider,
  record,
  refuse,
  ticked,
} from '../../common/connectors/rail-contract';
import { RAILS } from '../../common/connectors/rail';
import {
  CreateIntentInput,
  CreateIntentResult,
  IntentStatusResult,
  PaymentMethod,
  WebhookParseResult,
} from '../../common/interfaces/payment-rail-adapter.interface';
import { PrismaService } from '../../common/services/prisma.service';
import { FxRates } from '../crypto/fx';
import { CONVERT_TO, LAVA_CURRENCIES, LavaApi, METHODS, PERIODICITY } from './lava-api';
import { LavaContracts } from './lava-contracts';
import { LavaInvoices } from './lava-invoices';
import { LavaWebhooks } from './lava-webhooks';

export { LAVA_CURRENCIES } from './lava-api';
export { LAVA_UNMATCHED_EVENT } from './lava-webhooks';

/**
 * lava.top (gate.lava.top) — cards and СБП in roubles, cards and PayPal in
 * dollars and euros. API reference: https://gate.lava.top/docs.
 *
 * Every sale on lava.top is of an *offer* — a price of a product created in
 * the lava.top dashboard. An invoice here uses, in order: the price's own
 * offer (`Price.metadata.lavaOfferId`), the product's
 * (`Product.metadata.lavaOfferId`), or the default dynamic-price offer from
 * the provider settings, with the amount sent explicitly. Subscriptions need
 * an offer of their own with the matching period.
 *
 * The adapter is the rail as the rest of the service calls it; the work is in
 * its parts, built here and sharing its logger:
 *
 * - `lava-api`        settings, vocabulary tables and the HTTP client
 * - `lava-invoices`   opening an invoice: offer, conversion, the request
 * - `lava-contracts`  status, renewal evidence, subscription sync and cancel
 * - `lava-webhooks`   webhook parsing, refunds and chargebacks
 */
@RegisterConnector(RAILS.LAVA)
@Injectable()
export class LavaAdapter implements Connector {
  private readonly logger = new Logger(LavaAdapter.name);

  readonly fx: FxRates;
  private readonly invoices: LavaInvoices;
  private readonly contracts: LavaContracts;
  private readonly webhooks: LavaWebhooks;

  constructor(private readonly prisma: PrismaService) {
    this.fx = new FxRates(prisma);
    const api = new LavaApi(prisma);
    this.invoices = new LavaInvoices(prisma, api, this.fx);
    this.contracts = new LavaContracts(prisma, api, this.logger);
    this.webhooks = new LavaWebhooks(prisma, api, this.logger);
  }

  rail(): string {
    return RAILS.LAVA;
  }

  capabilities(): ConnectorCapabilities {
    return {
      supportedModes: ['PAYMENT', 'SUBSCRIPTION'],
      requiresRedirect: true,
      supportsCancel: true,
      selectableMethods: true,
      statusPolling: true,
      currencies: LAVA_CURRENCIES,
      convertsTo: [CONVERT_TO],
      collects: ['provider_managed', 'buyer_approved'],
    };
  }

  /**
   * A price with a lava.top offer of its own is sold by it — a plan then is a
   * lava.top subscription, which charges the offer's price. Anything else goes
   * through the general offer, whose amount is sent with each invoice: one
   * payment, one period. With no general offer saved, such an order is not
   * taken; nothing is assumed about one.
   */
  quote(order: QuoteInput, provider: QuoteProvider): Quote {
    const config = record(provider.config);
    if (!config.apiKey) return refuse('not_configured');
    const currency = order.currency.toUpperCase();
    const general =
      typeof config.defaultOfferId === 'string' && config.defaultOfferId.trim() !== '';
    const oneOff = (chargedIn: string): Quote =>
      general
        ? { ok: true, purpose: 'one_off', strategy: 'buyer_approved', chargedIn }
        : refuse('no_general_offer');

    if (!LAVA_CURRENCIES.includes(currency)) {
      return ticked(provider, currency) ? oneOff(CONVERT_TO) : refuse('currency');
    }
    const own =
      record(order.orderMetadata).lavaOfferId ||
      record(order.priceMetadata).lavaOfferId ||
      record(order.productMetadata).lavaOfferId;
    const discounted = order.amount.lt(order.listAmount.minus('0.005'));
    if (own && !discounted && order.productType !== 'open') {
      if (!order.recurring) {
        return { ok: true, purpose: 'one_off', strategy: 'buyer_approved', chargedIn: currency };
      }
      if (!PERIODICITY[order.interval ?? 'month']) return refuse('interval');
      return {
        ok: true,
        purpose: 'open_provider_subscription',
        strategy: 'provider_managed',
        chargedIn: currency,
      };
    }
    return oneOff(currency);
  }

  /** Card, СБП or PayPal — whatever lava.top carries for this currency. */
  async listMethods(context: { currency?: string } = {}): Promise<PaymentMethod[]> {
    const asked = String(context.currency ?? 'RUB').toUpperCase();
    // A converted price is paid the way a dollar price is, and the customer is told so.
    const converted = !METHODS[asked];
    const currency = converted ? CONVERT_TO : asked;
    return (METHODS[currency] ?? []).map((m) => ({
      id: m.id,
      type: m.id === 'SBP' ? 'sbp' : m.id === 'PAYPAL' ? 'paypal' : 'card',
      name: m.id,
      metadata: { method: m.id, ...(converted ? { chargedIn: CONVERT_TO } : {}) },
    }));
  }

  /**
   * lava.top signs its webhooks with the key set in its webhook settings, in
   * `X-Api-Key`, or with Basic auth — whichever the author chose there. That
   * key is not the API key used to call lava.top; comparing against the API
   * key, as this used to, only worked if the two were set to the same value.
   * The API key is still accepted when no webhook key is configured, so an
   * existing setup keeps working. Fails closed when nothing is configured.
   */
  verifyWebhook({ headers, config }: WebhookVerifyInput): boolean {
    const webhookKey = config.webhookKey || config.apiKey || '';
    const header = headers['x-api-key'];
    if (webhookKey && header && safeTimingSafeEqual(webhookKey, header)) return true;

    const user = config.webhookUsername || '';
    const password = config.webhookPassword || '';
    const auth = headers['authorization'];
    if (user && password && auth?.startsWith('Basic ')) {
      const expected = Buffer.from(`${user}:${password}`).toString('base64');
      return safeTimingSafeEqual(expected, auth.slice(6).trim());
    }
    return false;
  }

  async createPaymentIntent(input: CreateIntentInput): Promise<CreateIntentResult> {
    return this.invoices.createPaymentIntent(input);
  }

  /** Where a lava.top contract stands, with the amount it settled (lava-contracts). */
  async getIntentStatus(providerIntentId: string): Promise<IntentStatusResult> {
    return this.contracts.getIntentStatus(providerIntentId);
  }

  /** A subscription's state, read from lava.top instead of waiting for a webhook. */
  async syncSubscription(subscription: {
    providerSubscriptionId: string;
    currentPeriodEnd: Date;
    status: string;
  }): Promise<
    'subscription.renewed' | 'subscription.renewal_failed' | 'subscription.cancelled' | null
  > {
    return this.contracts.syncSubscription(subscription);
  }

  /** What a renewal is identified and priced by (lava-contracts). */
  async readRenewal(input: {
    providerSubscriptionId: string;
    currentPeriodEnd: Date;
    payload: Record<string, any>;
  }): Promise<RenewalEvidence | null> {
    return this.contracts.readRenewal(input);
  }

  /** Cancel a lava.top subscription, so it stops charging. */
  async cancelSubscription(input: {
    providerSubscriptionId: string;
    atPeriodEnd?: boolean;
  }): Promise<{ cancelled: boolean }> {
    return this.contracts.cancelSubscription(input);
  }

  /** A lava.top webhook as the event and entity the processor works on (lava-webhooks). */
  async handleWebhook(rawPayload: any): Promise<WebhookParseResult> {
    return this.webhooks.handleWebhook(rawPayload);
  }
}
