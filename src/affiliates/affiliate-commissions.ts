import { Logger } from '@nestjs/common';
import { Decimal } from '@prisma/client/runtime/library';
import { MoneyInput, toMoney } from '../common/money';
import { PrismaService } from '../common/services/prisma.service';
import { commissionFor } from './affiliate-money';
import { AffiliateQualification } from './affiliate-qualification';

/**
 * The commission engine: the commissions a paid first order creates up the
 * referral chain. Called by the payment orchestrator through
 * `AffiliatesService`, inside the fulfilment transaction it passes as `tx`.
 *
 * Built by `AffiliatesService` with its logger.
 */
export class AffiliateCommissions {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: Logger,
    private readonly qualification: AffiliateQualification,
  ) {}

  /**
   * Process multi-level commissions when an order is paid.
   *
   * Chain: buyer → L1 (direct referrer) → L2 (parent) → ... → L7 (root)
   *
   * Key behavior on disqualification/inactivity:
   * - If an affiliate is inactive or doesn't meet qualificationCriteria,
   *   they are SKIPPED and the level does NOT increment.
   * - This means the next qualified affiliate UP the chain gets the
   *   commission at the current level rate ("shift upward").
   *
   * Example with $20 product:
   *   Chain: You → Me → Wife → Friend
   *   If Me is disqualified:
   *     Friend buys → Wife gets L1 (15% = $3), You gets L2 (1% = $0.20)
   *     Me gets nothing, levels compress.
   *
   * `amount` is the order's amount as the database holds it (a `Decimal`); a
   * string or a number is read by its decimal text. How a commission is
   * computed and rounded: `affiliate-money.ts`.
   */
  async processMultiLevelCommissions(
    orderId: string,
    userId: string,
    amount: MoneyInput | null | undefined,
    currency: string,
    serviceId?: string,
    tx?: any,
  ): Promise<void> {
    const db = tx || this.prisma;

    const referral = await db.referral.findFirst({
      where: {
        referredUserId: userId,
        serviceId: serviceId || null,
      },
      include: { affiliate: true },
    });

    if (!referral) {
      return;
    }

    // Atomic check-and-set for firstOrderPaid to prevent double commission (H8)
    const updateResult = await db.referral.updateMany({
      where: {
        id: referral.id,
        firstOrderPaid: false,
      },
      data: {
        firstOrderPaid: true,
        firstOrderId: orderId,
      },
    });

    if (updateResult.count === 0) {
      this.logger.debug(
        `Referral ${referral.id} already has first order paid, skipping commission`,
      );
      return;
    }

    // Pre-load all referral levels for this service (sorted by level)
    let serviceLevels: any[] = [];
    if (serviceId) {
      serviceLevels = await db.referralLevel.findMany({
        where: { serviceId, isActive: true },
        orderBy: { level: 'asc' },
      });
    }

    const maxConfiguredLevel =
      serviceLevels.length > 0 ? Math.max(...serviceLevels.map((l: any) => l.level)) : 1;

    // Walk up the affiliate chain
    let currentAffiliate = referral.affiliate;
    let currentLevel = 1; // commission level (only increments for qualified affiliates)

    while (currentAffiliate && currentLevel <= maxConfiguredLevel) {
      // Get the referral level config for currentLevel
      const levelConfig = serviceLevels.find((l: any) => l.level === currentLevel);

      // Check if affiliate is active
      if (currentAffiliate.status !== 'active') {
        this.logger.debug(
          `Affiliate ${currentAffiliate.id} is inactive, shift upward (level stays ${currentLevel})`,
        );
        // Shift upward: walk to parent WITHOUT incrementing level
        currentAffiliate = currentAffiliate.parentAffiliateId
          ? await db.affiliate.findUnique({ where: { id: currentAffiliate.parentAffiliateId } })
          : null;
        continue; // level stays the same
      }

      // Check qualification criteria
      const criteria = levelConfig?.qualificationCriteria || {};
      const isQualified = await this.qualification.checkQualification(
        currentAffiliate,
        criteria,
        tx ? { tx, orderId, referralId: referral.id, buyerUserId: userId } : undefined,
      );

      if (!isQualified) {
        this.logger.debug(
          `Affiliate ${currentAffiliate.id} not qualified for level ${currentLevel}, shift upward`,
        );
        // Shift upward: walk to parent WITHOUT incrementing level
        currentAffiliate = currentAffiliate.parentAffiliateId
          ? await db.affiliate.findUnique({ where: { id: currentAffiliate.parentAffiliateId } })
          : null;
        continue; // level stays the same
      }

      // Get commission rate
      let commissionRate: Decimal | null = null;

      if (levelConfig) {
        commissionRate = toMoney(levelConfig.commissionRate);
      } else if (currentLevel === 1) {
        // Fallback for level 1 if no service levels configured
        commissionRate = toMoney(currentAffiliate.commissionRate);
      } else {
        break; // No rate for this level
      }

      const commissionAmount = commissionFor(amount, commissionRate);

      if (commissionAmount.gt(0)) {
        // Commission starts as 'pending' — becomes 'earned' after settlement period
        await db.affiliateCommission.create({
          data: {
            affiliateId: currentAffiliate.id,
            referralId: referral.id,
            orderId,
            level: currentLevel,
            amount: commissionAmount,
            commissionRate,
            currency,
            status: 'pending',
          },
        });

        this.logger.log(
          `Created L${currentLevel} pending commission for affiliate ${currentAffiliate.id}, order ${orderId}: ${commissionAmount} ${currency}`,
        );
      }

      // Move to parent AND increment level (affiliate was qualified)
      if (currentAffiliate.parentAffiliateId) {
        currentAffiliate = await db.affiliate.findUnique({
          where: { id: currentAffiliate.parentAffiliateId },
        });
      } else {
        currentAffiliate = null;
      }
      currentLevel++;
    }

    // Note: firstOrderPaid and firstOrderId already set atomically above (H8)
  }
}
