import { BadRequestException } from '@nestjs/common';
import {
  CreateIntentInput,
  opensProviderSubscription,
  CreateIntentResult,
} from '../../common/interfaces/payment-rail-adapter.interface';
import { PrismaService } from '../../common/services/prisma.service';
import { FxRates } from '../crypto/fx';
import {
  CONVERT_TO,
  LAVA_CURRENCIES,
  LavaApi,
  LavaProviderConfig,
  METHODS,
  PERIODICITY,
} from './lava-api';

/**
 * Opening a lava.top invoice for an order: which offer sells the price, what
 * a price in another currency is charged in dollars, and the invoice itself.
 */
export class LavaInvoices {
  constructor(
    private readonly prisma: PrismaService,
    private readonly api: LavaApi,
    private readonly fx: FxRates,
  ) {}

  /**
   * The dollars to charge for a price in a currency lava.top does not take:
   * the current rate plus the configured markup, rounded up to the cent so the
   * shop never receives less than the rate says.
   */
  private async convert(
    amount: number,
    from: string,
    config: LavaProviderConfig,
  ): Promise<{ charged: number; fx: Record<string, unknown> }> {
    const quote = await this.fx.quote(from);
    if (!quote) {
      throw new BadRequestException(
        `No current exchange rate for ${from}; this price cannot be charged by card right now`,
      );
    }
    const usd = FxRates.toUsd(amount, quote, config.fxMarkupPercent);
    const charged = Math.ceil(usd.mul(100).toNumber() - 1e-9) / 100;
    return {
      charged,
      fx: {
        from,
        amount: Number(amount),
        to: CONVERT_TO,
        charged,
        perUsd: quote.perUsd.toString(),
        source: quote.source,
        publishedAt: quote.publishedAt?.toISOString() ?? null,
        markupPercent: config.fxMarkupPercent,
      },
    };
  }

  /**
   * Which lava.top offer sells this price, and whether its amount has to be
   * sent. Refuses rather than overcharge: a fixed-price offer charges its own
   * price, so an order discounted below it can only go through the dynamic
   * default offer.
   */
  private async resolveOffer(
    input: CreateIntentInput,
    config: LavaProviderConfig,
  ): Promise<{ offerId: string; amount?: number; interval: string | null }> {
    const priceCode = input.metadata?.price_code as string | undefined;
    const price = priceCode
      ? await this.prisma.price.findUnique({
          where: { code: priceCode },
          include: { product: true },
        })
      : null;
    const priceMeta = (price?.metadata as Record<string, any>) || {};
    const productMeta = (price?.product?.metadata as Record<string, any>) || {};
    const own =
      input.metadata?.lavaOfferId || priceMeta.lavaOfferId || productMeta.lavaOfferId || null;
    const interval = price?.interval && price.interval !== 'none' ? price.interval : null;
    const discounted = !!price && Number(input.amount) < Number(price.amount) - 0.005;
    // An open product's amount is named per order: a fixed-price offer would
    // charge its own price instead, so it goes through the dynamic offer only.
    const open = price?.product?.type === 'open';

    if (own && !discounted && !open) return { offerId: String(own), interval };

    if (opensProviderSubscription(input)) {
      throw new BadRequestException(
        own
          ? 'A discounted lava.top subscription needs its own discounted offer; lava.top charges the offer price'
          : 'This subscription has no lava.top offer: set Price.metadata.lavaOfferId to a lava.top subscription offer',
      );
    }
    if (!config.defaultOfferId) {
      throw new BadRequestException(
        open
          ? 'An open product is sold on lava.top through a dynamic-price default offer; none is configured'
          : own
            ? 'This order is discounted below the lava.top offer price; configure a dynamic-price default offer to sell it'
            : 'No lava.top offer for this price: set Price.metadata.lavaOfferId, or a dynamic-price default offer in the LAVA provider settings',
      );
    }
    return { offerId: config.defaultOfferId, amount: Number(input.amount), interval };
  }

  async createPaymentIntent(input: CreateIntentInput): Promise<CreateIntentResult> {
    const config = await this.api.getConfig();
    const asked = String(input.currency).toUpperCase();
    const converting = !LAVA_CURRENCIES.includes(asked);
    if (converting && !config.convertFrom.includes(asked)) {
      throw new BadRequestException(
        `lava.top takes ${LAVA_CURRENCIES.join(', ')}; this price is in ${input.currency}`,
      );
    }
    if (converting && opensProviderSubscription(input)) {
      throw new BadRequestException(
        `A subscription in ${asked} cannot be charged by card: lava.top bills subscriptions in its own currencies`,
      );
    }
    const currency = converting ? CONVERT_TO : asked;

    const email = input.metadata?.buyerEmail || input.metadata?.email;
    if (!email) {
      throw new BadRequestException('lava.top needs the buyer’s email, and this account has none');
    }

    let offerId: string;
    let amount: number | undefined;
    let interval: string | null = null;
    let fx: Record<string, unknown> | null = null;
    if (converting) {
      // Every offer has a price of its own; a converted amount needs the dynamic one.
      if (!config.defaultOfferId) {
        throw new BadRequestException(
          `Charging ${asked} prices by card needs a dynamic-price default offer in the LAVA provider settings`,
        );
      }
      const converted = await this.convert(Number(input.amount), asked, config);
      offerId = config.defaultOfferId;
      amount = converted.charged;
      fx = converted.fx;
    } else {
      ({ offerId, amount, interval } = await this.resolveOffer(input, config));
    }

    let periodicity = 'ONE_TIME';
    if (opensProviderSubscription(input)) {
      periodicity = PERIODICITY[interval ?? 'month'] ?? '';
      if (!periodicity) {
        throw new BadRequestException(`lava.top has no subscription period for "${interval}"`);
      }
    }

    const methodId = String(input.method || input.metadata?.paymentMethod || '').toUpperCase();
    const method = (METHODS[currency] ?? []).find((m) => m.id === methodId);

    const body: Record<string, any> = {
      email,
      offerId,
      currency,
      periodicity,
      ...(amount !== undefined ? { amount } : {}),
      ...(method ? { paymentProvider: method.provider } : {}),
      ...(method?.method ? { paymentMethod: method.method } : {}),
      ...(input.metadata?.buyerLanguage ? { buyerLanguage: input.metadata.buyerLanguage } : {}),
      ...(input.metadata?.clientUtm ? { clientUtm: input.metadata.clientUtm } : {}),
    };
    // The customer comes back to our checkout page whatever happened — it
    // checks the payment with lava.top itself and then goes on to the shop's
    // success page, so a missing or late webhook costs nothing. Without these
    // the customer finished on lava.top's page with no way back.
    const back = input.metadata?.checkoutReturnUrl
      ? `${input.metadata.checkoutReturnUrl}?returned=1`
      : input.successUrl || input.metadata?.returnUrl;
    if (back) {
      body.successful_return_url = back;
      body.failure_return_url = back;
      body.cancel_return_url = back;
    }

    let invoice: any;
    try {
      invoice = await this.api.call(config, '/api/v3/invoice', { method: 'POST', body });
    } catch (error: any) {
      // lava.top refusing the invoice — an amount outside its limits, an offer
      // it does not have — is something the customer or admin can act on, not
      // a server fault. It used to surface as a bare "Internal server error".
      if (error.status && error.status >= 400 && error.status < 500 && error.status !== 401) {
        throw new BadRequestException(
          `lava.top could not open this payment: ${String(error.message).replace(/^lava\.top \d+: /, '')}`,
        );
      }
      throw error;
    }
    if (!invoice?.id || !invoice?.paymentUrl) {
      throw new Error('lava.top created no payment link for this offer');
    }

    return {
      providerIntentId: invoice.id,
      checkoutUrl: invoice.paymentUrl,
      metadata: {
        lava_contract_id: invoice.id,
        lava_status: invoice.status,
        lava_offer_id: offerId,
        lava_amount_total: invoice.amountTotal ?? null,
        buyerEmail: email,
        periodicity,
        order_id: input.orderId,
        ...(fx ? { fx } : {}),
      },
    };
  }
}
