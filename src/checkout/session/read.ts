import { NotFoundException } from '@nestjs/common';
import { productTranslations } from '../../catalog/product-i18n';
import { Connector } from '../../common/connectors/connector.interface';
import { toMoney } from '../../common/money';
import { PrismaService } from '../../common/services/prisma.service';
import { PaymentOrchestratorService } from '../../payment-orchestrator/payment-orchestrator.service';
import { OpenSalePolicy } from '../open-sale.policy';
import { quoteInput, railDecision } from '../rail-decision';
import { SessionAccess } from './access';

/**
 * A session as the checkout page shows it: the order, what is being bought,
 * the payment methods that can take it and the payment already under way.
 */
export class SessionReader {
  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentOrchestrator: PaymentOrchestratorService,
    private readonly access: SessionAccess,
    private readonly openPolicy?: OpenSalePolicy,
  ) {}

  /**
   * Get session details for the checkout page.
   * Returns order info, product, price, and available payment methods.
   */
  async getSession(
    sessionId: string,
    userId?: string,
    callerServiceId?: string,
    /** The token from the checkout link: opens the order without a session. */
    linkToken?: string,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id: sessionId },
      include: {
        price: {
          include: {
            product: true,
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('Checkout session not found');
    }

    if (linkToken) {
      this.access.assertLink(order, linkToken);
    } else if (userId && order.userId !== userId) {
      // A signed-in user: their own order — or a guest order they are the
      // first to open.
      order.userId = await this.access.claimGuestOrder(order, userId);
    }

    // A service key used to skip the ownership check entirely, which made every
    // checkout session in the platform readable by any registered module —
    // user id, product, amount and all. A service sees its own sessions.
    if (callerServiceId && order.price?.product?.serviceId !== callerServiceId) {
      throw new NotFoundException('Checkout session not found');
    }

    // Get available payment methods
    const providers = await this.prisma.paymentProvider.findMany({
      where: { isActive: true },
      select: {
        code: true,
        name: true,
        supportedModes: true,
        currencies: true,
        config: true,
      },
    });

    // A rail that declares which currencies it can take is not offered for a
    // price in any other — crypto sells dollar prices only. A rail whose
    // customer picks a method first (a crypto network) brings its options,
    // and is not offered when it has none to give.
    // The credentials in `config` never leave: it is read here and left behind.
    type Offered = Omit<(typeof providers)[number], 'config'> & { options?: unknown[] };
    const paymentMethods: Offered[] = [];
    const asked = quoteInput(order as any);
    for (const { config, ...provider } of providers) {
      let connector: Connector | null = null;
      try {
        connector = this.paymentOrchestrator.getAdapter(provider.code) as Connector;
      } catch {
        connector = null;
      }
      const capabilities = connector?.capabilities?.();
      const currency = String(order.currency).toUpperCase();
      // A currency the rail cannot take natively is still offered when it can
      // convert it and the admin ticked that currency on the provider.
      const converted =
        !!capabilities?.convertsTo?.length &&
        provider.currencies.map((c) => c.toUpperCase()).includes(currency);
      if (
        capabilities?.currencies?.length &&
        !capabilities.currencies.includes(currency) &&
        !converted
      ) {
        continue;
      }
      const decision = railDecision(connector, { ...provider, config }, asked);
      if (decision && !decision.ok) continue;
      if (capabilities?.selectableMethods && connector) {
        const options = connector.listMethods
          ? await connector.listMethods({ currency: order.currency }).catch(() => [])
          : [];
        if (options.length === 0) continue;
        paymentMethods.push({ ...provider, options });
        continue;
      }
      paymentMethods.push(provider);
    }
    // An open product's amount is the seller's: a rail whose provider minimum
    // it does not meet is not offered (fixed prices are left as they were).
    if (order.price.product.type === 'open' && this.openPolicy) {
      const eligible = new Set(
        await this.openPolicy.eligibleRails(order.currency, toMoney(order.amount)),
      );
      for (let i = paymentMethods.length - 1; i >= 0; i--) {
        if (!eligible.has(paymentMethods[i].code)) paymentMethods.splice(i, 1);
      }
    }

    // The payment already under way, for a rail with no page of its own: the
    // checkout page shows the crypto invoice again after a reload, and keeps
    // showing its progress once the order has moved past `created`.
    const latestIntent = await this.prisma.paymentIntent.findFirst({
      where: {
        orderId: order.id,
        status: { in: ['created', 'opened', 'paid'] },
        supersededAt: null,
      },
      orderBy: { createdAt: 'desc' },
    });
    let payment: Record<string, any> | null = null;
    // A payment the customer is completing on the provider's own page: the
    // checkout page shows "finish paying" and keeps checking, instead of
    // calling a session that is merely waiting "expired".
    const pending =
      latestIntent &&
      ['created', 'opened'].includes(latestIntent.status) &&
      latestIntent.checkoutUrl
        ? {
            rail: latestIntent.rail,
            status: latestIntent.status,
            checkoutUrl: latestIntent.checkoutUrl,
          }
        : null;
    if (latestIntent) {
      try {
        const connector = this.paymentOrchestrator.getAdapter(latestIntent.rail) as Connector;
        const described = connector.describeIntent
          ? await connector.describeIntent(latestIntent)
          : null;
        payment = described
          ? { ...described, rail: latestIntent.rail, intentStatus: latestIntent.status }
          : null;
      } catch {
        payment = null;
      }
    }

    const metadata = (order.metadata as Record<string, any>) || {};

    return {
      sessionId: order.id,
      status: order.status,
      product: {
        name: order.price.product.name,
        code: order.price.product.code,
        type: order.price.product.type,
        description: (order.price.product.metadata as Record<string, any>)?.description || null,
        /** Name/description per language; the page picks its own (metadata.i18n). */
        i18n: productTranslations(order.price.product.metadata),
      },
      price: {
        code: order.price.code,
        amount: order.amount,
        currency: order.currency,
        interval: order.price.interval,
      },
      mode: order.mode,
      successUrl: metadata.successUrl || null,
      errorUrl: metadata.errorUrl || null,
      paymentMethods,
      payment,
      pending,
      // A cart's lines, for the page to list (createCartSession).
      ...(Array.isArray(metadata.cart)
        ? {
            items: metadata.cart.map((l: Record<string, unknown>) => ({
              productName: String(l.productName ?? ''),
              quantity: Number(l.quantity ?? 1),
              lineAmount: String(l.lineAmount ?? ''),
            })),
          }
        : {}),
    };
  }
}
