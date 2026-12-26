import { PrismaService } from '../common/services/prisma.service';
import { FunnelService } from '../funnel/funnel.service';
import { PromoCodesService } from '../promo-codes/promo-codes.service';
import { ProductSearchService } from '../rag/product-search.service';
import { RecommendationsService } from '../recommendations/recommendations.service';

/**
 * What each read tool of the assistant does. A person's tool reads the rows
 * of `userId`, which is the caller the token named and never an argument of
 * the model; an admin tool refuses anyone else before it reads anything.
 *
 * Action tools do not come here: `AssistantService.executeTool` turns those
 * into a proposal first.
 */
export class AssistantReadTools {
  constructor(
    private readonly prisma: PrismaService,
    private readonly funnelService: FunnelService,
    private readonly promoCodesService: PromoCodesService,
    private readonly productSearchService: ProductSearchService,
    private readonly recommendationsService: RecommendationsService,
  ) {}

  async execute(name: string, args: any, userId: string, isAdmin: boolean): Promise<any> {
    switch (name) {
      case 'validate_promo_code': {
        return this.promoCodesService.validatePromoCode(args.code, args.priceId, userId);
      }
      case 'get_my_orders': {
        const where: any = { userId };
        if (args.status) where.status = args.status;
        return this.prisma.order.findMany({
          where,
          include: { price: { include: { product: true } } },
          take: 20,
          orderBy: { createdAt: 'desc' },
        });
      }

      case 'get_my_subscriptions':
        return this.prisma.subscription.findMany({
          where: { userId },
          include: { price: { include: { product: true } } },
        });

      case 'get_my_entitlements':
        return this.prisma.entitlement.findMany({
          where: { userId, status: 'active' },
        });

      case 'get_catalog': {
        const where: any = { isActive: true };
        if (args.serviceId) where.serviceId = args.serviceId;
        return this.prisma.product.findMany({
          where,
          include: {
            prices: { where: { isActive: true } },
            service: true,
          },
        });
      }

      case 'get_my_referral_stats': {
        const affiliate = await this.prisma.affiliate.findFirst({
          where: { userId },
        });
        if (!affiliate) {
          return { affiliate: null, referralCount: 0, totalCommissions: 0 };
        }
        const referralCount = await this.prisma.referral.count({
          where: { affiliateId: affiliate.id },
        });
        const commissions = await this.prisma.affiliateCommission.aggregate({
          where: { affiliateId: affiliate.id },
          _sum: { amount: true },
        });
        return {
          affiliate,
          referralCount,
          totalCommissions: commissions._sum.amount || 0,
        };
      }

      // Admin tools
      case 'get_admin_stats': {
        if (!isAdmin) throw new Error('Admin access required');
        const [totalOrders, revenue, activeSubscriptions, totalAffiliates] = await Promise.all([
          this.prisma.order.count(),
          this.prisma.order.aggregate({
            where: { status: 'paid' },
            _sum: { amount: true },
          }),
          this.prisma.subscription.count({
            where: { status: 'active' },
          }),
          this.prisma.affiliate.count(),
        ]);
        return {
          totalOrders,
          revenue: revenue._sum.amount || 0,
          activeSubscriptions,
          totalAffiliates,
        };
      }

      case 'recommend_products': {
        return this.recommendationsService.getNextBestOffers(userId, {
          surface: 'assistant',
          limit: args.limit,
        });
      }

      case 'search_catalog': {
        return this.productSearchService.semanticSearchProducts(args.query, {
          limit: args.limit,
        });
      }

      case 'search_orders': {
        if (!isAdmin) throw new Error('Admin access required');
        // Fuzzy free-text search takes precedence over exact filters
        if (args.query) {
          return this.productSearchService.fuzzySearchOrders(args.query, {
            page: args.page,
            limit: args.limit,
          });
        }
        const searchWhere: any = {};
        if (args.status) searchWhere.status = args.status;
        if (args.userId) searchWhere.userId = args.userId;
        const page = args.page || 1;
        const limit = args.limit || 20;
        const [items, total] = await Promise.all([
          this.prisma.order.findMany({
            where: searchWhere,
            include: { price: { include: { product: true } } },
            take: limit,
            skip: (page - 1) * limit,
            orderBy: { createdAt: 'desc' },
          }),
          this.prisma.order.count({ where: searchWhere }),
        ]);
        return { items, total, page, limit };
      }

      case 'get_funnel_metrics': {
        if (!isAdmin) throw new Error('Admin access required');
        const params: any = {};
        if (args.serviceId) params.serviceId = args.serviceId;
        if (args.days) {
          params.from = new Date(Date.now() - args.days * 86400000);
        }
        return this.funnelService.getFunnelMetrics(params);
      }

      case 'get_abandoned_checkouts': {
        if (!isAdmin) throw new Error('Admin access required');
        return this.funnelService.getAbandonedCheckouts({
          page: args.page,
          limit: args.limit,
        });
      }

      case 'get_services': {
        if (!isAdmin) throw new Error('Admin access required');
        return this.prisma.service.findMany({
          where: { isActive: true },
          select: { id: true, code: true, name: true, isActive: true, createdAt: true },
        });
      }

      case 'get_promo_codes': {
        if (!isAdmin) throw new Error('Admin access required');
        return this.prisma.promoCode.findMany({
          include: { _count: { select: { usages: true } } },
        });
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }
}
