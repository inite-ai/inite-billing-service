import { PrismaService } from '../common/services/prisma.service';
import { TemplateLocale, TemplateParams } from '../notifications/templates';
import { OutreachContext } from './outreach-generator.service';

/**
 * What a message may say: the product, the amount, the dates and the link
 * of the order or subscription it is about, once for the template and once
 * for the generator. No contact details are read: none reach the model.
 */
export class OutreachContextReader {
  constructor(
    private readonly prisma: PrismaService,
    private readonly frontendUrl: () => string,
  ) {}

  async gatherContext(
    outreach: {
      trigger: string;
      orderId: string | null;
      subscriptionId: string | null;
      step: number;
    },
    locale: TemplateLocale,
  ): Promise<{
    ctaUrl: string;
    templateParams: TemplateParams;
    llmContext: OutreachContext;
  }> {
    let productName: string | undefined;
    let serviceName: string | undefined;
    let amount: string | undefined;
    let currency: string | undefined;
    let interval: string | undefined;
    let daysOverdue: number | undefined;
    let periodEnd: string | undefined;
    let ctaUrl = `${this.frontendUrl()}/subscriptions`;

    if (outreach.orderId) {
      const order = await this.prisma.order.findUnique({
        where: { id: outreach.orderId },
        include: {
          price: { include: { product: { include: { service: true } } } },
        },
      });
      if (order) {
        productName = order.price?.product?.name;
        serviceName = order.price?.product?.service?.name;
        amount = order.amount?.toString();
        currency = order.currency;
        ctaUrl = `${this.frontendUrl()}/checkout/${order.id}`;
      }
    }

    if (outreach.subscriptionId) {
      const sub = await this.prisma.subscription.findUnique({
        where: { id: outreach.subscriptionId },
        include: {
          price: { include: { product: { include: { service: true } } } },
        },
      });
      if (sub) {
        productName = productName ?? sub.price?.product?.name;
        serviceName = serviceName ?? sub.price?.product?.service?.name;
        amount = amount ?? sub.price?.amount?.toString();
        currency = currency ?? sub.price?.currency;
        interval = sub.price?.interval ?? undefined;
        periodEnd = sub.currentPeriodEnd.toISOString().slice(0, 10);
        if (outreach.trigger === 'dunning') {
          daysOverdue = Math.max(
            0,
            Math.floor((Date.now() - sub.currentPeriodEnd.getTime()) / 86_400_000),
          );
        }
      }
    }

    const ctaLabels: Record<string, Record<TemplateLocale, string>> = {
      abandoned_checkout: { en: 'Complete payment', ru: 'Завершить оплату' },
      dunning: { en: 'Update payment', ru: 'Обновить оплату' },
      winback: { en: 'Resume subscription', ru: 'Возобновить подписку' },
      trial_ending: { en: 'Manage subscription', ru: 'Управлять подпиской' },
    };
    const ctaLabel = ctaLabels[outreach.trigger]?.[locale];

    const templateParams: TemplateParams = {
      productName,
      serviceName,
      amount,
      currency,
      daysOverdue,
      periodEnd,
      ctaUrl,
      ctaLabel,
    };

    const llmContext: OutreachContext = {
      trigger: outreach.trigger,
      locale,
      productName,
      serviceName,
      amount,
      currency,
      interval,
      daysOverdue,
      periodEnd,
      ctaLabel,
    };

    return { ctaUrl, templateParams, llmContext };
  }
}
