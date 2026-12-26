import { PrismaService } from '../common/services/prisma.service';

/**
 * What the order or subscription behind an outreach message says now:
 * whether the reason to write still holds (before sending), and how it
 * ended (after). Reads only.
 */
export class OutreachState {
  constructor(private readonly prisma: PrismaService) {}

  async isStillRelevant(outreach: {
    trigger: string;
    orderId: string | null;
    subscriptionId: string | null;
  }): Promise<boolean> {
    switch (outreach.trigger) {
      case 'abandoned_checkout': {
        if (!outreach.orderId) return false;
        const order = await this.prisma.order.findUnique({
          where: { id: outreach.orderId },
        });
        return order?.status === 'created';
      }
      case 'dunning': {
        if (!outreach.subscriptionId) return false;
        const sub = await this.prisma.subscription.findUnique({
          where: { id: outreach.subscriptionId },
        });
        return sub?.status === 'past_due';
      }
      case 'winback': {
        if (!outreach.subscriptionId) return false;
        const sub = await this.prisma.subscription.findUnique({
          where: { id: outreach.subscriptionId },
        });
        return !!sub && sub.cancelAtPeriodEnd && !['ended', 'canceled'].includes(sub.status);
      }
      case 'trial_ending': {
        if (!outreach.subscriptionId) return false;
        const sub = await this.prisma.subscription.findUnique({
          where: { id: outreach.subscriptionId },
        });
        return sub?.status === 'trialing';
      }
      default:
        return false;
    }
  }

  async resolveOutcome(outreach: {
    trigger: string;
    orderId: string | null;
    subscriptionId: string | null;
  }): Promise<string | null> {
    switch (outreach.trigger) {
      case 'abandoned_checkout': {
        if (!outreach.orderId) return 'none';
        const order = await this.prisma.order.findUnique({
          where: { id: outreach.orderId },
        });
        if (!order) return 'none';
        if (['paid'].includes(order.status)) return 'converted';
        if (['failed', 'expired'].includes(order.status)) return 'churned';
        return null;
      }
      case 'dunning': {
        if (!outreach.subscriptionId) return 'none';
        const sub = await this.prisma.subscription.findUnique({
          where: { id: outreach.subscriptionId },
        });
        if (!sub) return 'none';
        if (sub.status === 'active') return 'resolved';
        if (['ended', 'canceled'].includes(sub.status)) return 'churned';
        return null;
      }
      case 'winback': {
        if (!outreach.subscriptionId) return 'none';
        const sub = await this.prisma.subscription.findUnique({
          where: { id: outreach.subscriptionId },
        });
        if (!sub) return 'none';
        if (!sub.cancelAtPeriodEnd && ['active', 'trialing'].includes(sub.status)) {
          return 'converted';
        }
        if (['ended', 'canceled'].includes(sub.status)) return 'churned';
        return null;
      }
      case 'trial_ending': {
        if (!outreach.subscriptionId) return 'none';
        const sub = await this.prisma.subscription.findUnique({
          where: { id: outreach.subscriptionId },
        });
        if (!sub) return 'none';
        if (sub.status === 'active') return 'converted';
        if (['ended', 'canceled'].includes(sub.status)) return 'churned';
        return null;
      }
      default:
        return 'none';
    }
  }
}
