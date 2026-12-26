import { Logger } from '@nestjs/common';
import { toMoney } from '../common/money';
import { PrismaService } from '../common/services/prisma.service';
import { criterionAmount } from './affiliate-money';

/** Safety cap on downline traversal — bounds a pathological/deep tree. */
const MAX_DOWNLINE_NODES = 10_000;

/**
 * Whether an affiliate meets the criteria of a referral level, and the walk
 * of its downline that one of the criteria needs. Reads only.
 *
 * Built by `AffiliatesService` with its logger. `downline` is the service's
 * own `getDownlineUserIds`, so the walk a qualification check makes is the
 * one the service exposes.
 */
export class AffiliateQualification {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: Logger,
    private readonly downline: (affiliateId: string, db: any) => Promise<string[]>,
  ) {}

  /**
   * Collect every user id in an affiliate's downline (breadth-first).
   *
   * The traversal is level-batched (two queries per level, not N+1),
   * cycle-safe (a `visited` set — the old queue-based walk could loop forever on
   * a referral cycle), and bounded by MAX_DOWNLINE_NODES. `db` is the
   * fulfilment transaction when qualification is checked from one: see
   * `checkQualification`.
   */
  async getDownlineUserIds(affiliateId: string, db: any = this.prisma): Promise<string[]> {
    const userIds: string[] = [];
    const visitedAffiliates = new Set<string>([affiliateId]);
    let frontier: string[] = [affiliateId];

    while (frontier.length > 0 && userIds.length < MAX_DOWNLINE_NODES) {
      const referrals = await db.referral.findMany({
        where: { affiliateId: { in: frontier } },
        select: { referredUserId: true },
      });
      const referredUserIds = referrals.map((r: any) => r.referredUserId);
      if (referredUserIds.length === 0) break;
      userIds.push(...referredUserIds);

      // Which of those referred users are themselves affiliates? One query for
      // the whole level instead of one per referral.
      const childAffiliates = await db.affiliate.findMany({
        where: { userId: { in: referredUserIds } },
        select: { id: true },
      });
      frontier = childAffiliates
        .map((a: any) => a.id)
        .filter((id: string) => !visitedAffiliates.has(id));
      frontier.forEach((id: string) => visitedAffiliates.add(id));
    }

    if (userIds.length >= MAX_DOWNLINE_NODES) {
      this.logger.warn(
        `getDownlineUserIds(${affiliateId}) hit the ${MAX_DOWNLINE_NODES}-node cap; downline metrics truncated`,
      );
    }

    return userIds;
  }

  /**
   * Whether an affiliate meets a level's criteria, on committed history.
   *
   * From a fulfilment (`inFlight` given) the reads run on that transaction's
   * own connection. They used to run on the root client, to keep what the
   * transaction had written out of the counts; but the transaction waits for
   * them either way, so that kept nothing short and asked the pool for a
   * second connection while the first was held: with every connection held by
   * a fulfilment at this step, none of them could go on.
   *
   * What the transaction has written and not committed is left out by name
   * instead, so the counts are what they were: the order being paid, and the
   * referral whose first order it is. The transaction writes nothing else
   * these queries read, except the buyer's own subscriptions; those are
   * read on the root client in the one case they are asked about, an
   * affiliate who is the buyer (a referral chain that comes back to its
   * start), because a row the transaction changed cannot be told from one it
   * did not.
   */
  async checkQualification(
    affiliate: any,
    criteria: any,
    inFlight?: { tx: any; orderId: string; referralId: string; buyerUserId: string },
  ): Promise<boolean> {
    if (!criteria || Object.keys(criteria).length === 0) {
      return true; // No criteria = always qualified
    }

    const db = inFlight?.tx ?? this.prisma;
    const notThisOrder = inFlight ? { id: { not: inFlight.orderId } } : {};
    const notThisReferral = inFlight ? { id: { not: inFlight.referralId } } : {};
    const subscriptions = inFlight && affiliate.userId === inFlight.buyerUserId ? this.prisma : db;

    // minDirectReferrals — minimum total direct referrals
    if (criteria.minDirectReferrals) {
      const count = await db.referral.count({
        where: { affiliateId: affiliate.id },
      });
      if (count < criteria.minDirectReferrals) {
        this.logger.debug(
          `Affiliate ${affiliate.id} failed minDirectReferrals: ${count} < ${criteria.minDirectReferrals}`,
        );
        return false;
      }
    }

    // minActiveReferrals — minimum referrals who have paid first order
    if (criteria.minActiveReferrals) {
      const count = await db.referral.count({
        where: { affiliateId: affiliate.id, firstOrderPaid: true, ...notThisReferral },
      });
      if (count < criteria.minActiveReferrals) {
        this.logger.debug(
          `Affiliate ${affiliate.id} failed minActiveReferrals: ${count} < ${criteria.minActiveReferrals}`,
        );
        return false;
      }
    }

    // minPersonalOrders — affiliate must have placed N orders themselves
    if (criteria.minPersonalOrders) {
      const count = await db.order.count({
        where: { userId: affiliate.userId, status: 'paid', ...notThisOrder },
      });
      if (count < criteria.minPersonalOrders) {
        this.logger.debug(
          `Affiliate ${affiliate.id} failed minPersonalOrders: ${count} < ${criteria.minPersonalOrders}`,
        );
        return false;
      }
    }

    // personalPurchaseRequired — affiliate must have at least one active subscription or paid order
    if (criteria.personalPurchaseRequired) {
      const hasOrder = await db.order.findFirst({
        where: { userId: affiliate.userId, status: 'paid', ...notThisOrder },
      });
      const hasSub = await subscriptions.subscription.findFirst({
        where: {
          userId: affiliate.userId,
          status: { in: ['active', 'trialing'] },
        },
      });
      if (!hasOrder && !hasSub) {
        this.logger.debug(`Affiliate ${affiliate.id} failed personalPurchaseRequired`);
        return false;
      }
    }

    // minDownlineOrders — minimum paid orders across entire downline structure
    if (criteria.minDownlineOrders) {
      const downlineUserIds = await this.downline(affiliate.id, db);
      const count = await db.order.count({
        where: {
          userId: { in: downlineUserIds },
          status: 'paid',
          ...notThisOrder,
        },
      });
      if (count < criteria.minDownlineOrders) {
        this.logger.debug(
          `Affiliate ${affiliate.id} failed minDownlineOrders: ${count} < ${criteria.minDownlineOrders}`,
        );
        return false;
      }
    }

    // minMonthlyVolume — minimum monthly sales volume from downline
    if (criteria.minMonthlyVolume) {
      const monthAgo = new Date();
      monthAgo.setMonth(monthAgo.getMonth() - 1);
      const volume = await db.affiliateCommission.aggregate({
        where: {
          affiliateId: affiliate.id,
          status: { in: ['earned', 'paid'] },
          earnedAt: { gte: monthAgo },
        },
        _sum: { amount: true },
      });
      // Compared as decimals: a volume of 0.1 + 0.2 meets a threshold of 0.3,
      // and a sum past 2^53 keeps its last digits.
      const total = toMoney(volume._sum.amount);
      const threshold = criterionAmount(criteria.minMonthlyVolume);
      if (threshold && total.lt(threshold)) {
        this.logger.debug(
          `Affiliate ${affiliate.id} failed minMonthlyVolume: ${total} < ${criteria.minMonthlyVolume}`,
        );
        return false;
      }
    }

    return true;
  }
}
