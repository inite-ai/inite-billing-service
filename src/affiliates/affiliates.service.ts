import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { Decimal } from '@prisma/client/runtime/library';
import { randomInt } from 'crypto';
import { PrismaService } from '../common/services/prisma.service';
import { ConfigService } from '@nestjs/config';
import {
  AffiliateResponseDto,
  ReferralResponseDto,
  CommissionResponseDto,
  PayoutResponseDto,
  AffiliateStatsDto,
} from '../common/dto/affiliate.dto';
import { ReferralLevelsService } from './referral-levels.service';
import { resolveFrontendUrl } from '../common/config/frontend-url';
import { MoneyInput } from '../common/money';
import { currencyBalances } from './affiliate-ledger';
import { AffiliateCommissions } from './affiliate-commissions';
import {
  mapAffiliateToDto,
  mapCommissionToDto,
  mapPayoutToDto,
  mapReferralToDto,
} from './affiliate-mappers';
import { AffiliateQualification } from './affiliate-qualification';
import { AffiliateWithdrawals } from './affiliate-withdrawals';

/**
 * The affiliate programme, as the rest of the service calls it: accounts and
 * referral tracking, and the reads of an affiliate's referrals, commissions,
 * payouts, stats and tree. The rest is handed on, with the same arguments and
 * the same transaction:
 *
 * - `affiliate-qualification`  whether an affiliate meets a level's criteria; the downline walk
 * - `affiliate-commissions`    the commissions a paid first order creates up the chain
 * - `affiliate-withdrawals`    the balance per currency and the withdrawal request
 * - `affiliate-mappers`        rows as the API answers them
 *
 * The parts are built here and not provided to Nest: they share this
 * service's logger, so the log lines keep its name.
 */
@Injectable()
export class AffiliatesService {
  private readonly logger = new Logger(AffiliatesService.name);
  private readonly baseUrl: string;
  private readonly qualification: AffiliateQualification;
  private readonly commissions: AffiliateCommissions;
  private readonly withdrawals: AffiliateWithdrawals;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly referralLevelsService: ReferralLevelsService,
  ) {
    this.baseUrl = resolveFrontendUrl(this.configService);
    this.qualification = new AffiliateQualification(prisma, this.logger, (affiliateId, db) =>
      this.getDownlineUserIds(affiliateId, db),
    );
    this.commissions = new AffiliateCommissions(prisma, this.logger, this.qualification);
    this.withdrawals = new AffiliateWithdrawals(prisma, this.logger);
  }

  private generateReferralCode(): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 8; i++) {
      code += chars.charAt(randomInt(chars.length));
    }
    return code;
  }

  async createOrGetAffiliate(
    userId: string,
    referralCode?: string,
    serviceId?: string,
  ): Promise<AffiliateResponseDto> {
    // Check if affiliate already exists for this user+service
    let affiliate = await this.prisma.affiliate.findFirst({
      where: { userId, serviceId: serviceId || null },
    });

    if (affiliate) {
      return this.mapAffiliateToDto(affiliate);
    }

    let code = referralCode;
    if (!code) {
      code = this.generateReferralCode();
      while (await this.prisma.affiliate.findUnique({ where: { referralCode: code } })) {
        code = this.generateReferralCode();
      }
    } else {
      const existing = await this.prisma.affiliate.findUnique({
        where: { referralCode: code },
      });
      if (existing) {
        throw new BadRequestException(`Referral code already taken: ${code}`);
      }
    }

    // If there's a parent referral (this user was referred), link the parent
    let parentAffiliateId: string | undefined;
    if (serviceId) {
      const referral = await this.prisma.referral.findFirst({
        where: { referredUserId: userId, serviceId },
        include: { affiliate: true },
      });
      if (referral) {
        parentAffiliateId = referral.affiliateId;
      }
    }

    // Circular referral chain prevention (H5): walk parent chain and check for cycles
    if (parentAffiliateId) {
      let currentParentId: string | null = parentAffiliateId;
      const visited = new Set<string>();
      while (currentParentId) {
        if (visited.has(currentParentId)) {
          // Already visited this node — break to avoid infinite loop
          parentAffiliateId = undefined;
          break;
        }
        visited.add(currentParentId);
        const parentAff: any = await this.prisma.affiliate.findUnique({
          where: { id: currentParentId },
        });
        if (!parentAff) break;
        if (parentAff.userId === userId) {
          // The new affiliate's userId already appears in the parent chain — break chain
          this.logger.warn(
            `Circular referral detected: userId ${userId} already in parent chain. Breaking link.`,
          );
          parentAffiliateId = undefined;
          break;
        }
        currentParentId = parentAff.parentAffiliateId;
      }
    }

    affiliate = await this.prisma.affiliate.create({
      data: {
        userId,
        serviceId,
        parentAffiliateId,
        referralCode: code,
        status: 'active',
        commissionRate: 0.5,
      },
    });

    this.logger.log(`Created affiliate account for user ${userId} with code ${code}`);

    return this.mapAffiliateToDto(affiliate);
  }

  async getAffiliateByUserId(userId: string, serviceId?: string): Promise<AffiliateResponseDto> {
    const where: any = { userId };
    if (serviceId) {
      where.serviceId = serviceId;
    } else {
      where.serviceId = null;
    }

    const affiliate = await this.prisma.affiliate.findFirst({ where });

    if (!affiliate) {
      throw new NotFoundException(`Affiliate not found for user: ${userId}`);
    }

    return this.mapAffiliateToDto(affiliate);
  }

  async getAffiliateByCode(referralCode: string): Promise<AffiliateResponseDto | null> {
    const affiliate = await this.prisma.affiliate.findUnique({
      where: { referralCode },
    });

    if (!affiliate) {
      return null;
    }

    return this.mapAffiliateToDto(affiliate);
  }

  async trackReferral(
    affiliateId: string,
    referredUserId: string,
    referralCode: string,
    serviceId?: string,
  ): Promise<ReferralResponseDto> {
    // Self-referral prevention (C3)
    const affiliate = await this.prisma.affiliate.findUnique({
      where: { id: affiliateId },
    });
    if (affiliate && affiliate.userId === referredUserId) {
      throw new BadRequestException('Cannot refer yourself');
    }

    // Check if referral already exists for this user+service
    const existing = await this.prisma.referral.findFirst({
      where: {
        referredUserId,
        serviceId: serviceId || null,
      },
    });

    if (existing) {
      return this.mapReferralToDto(existing);
    }

    const referral = await this.prisma.referral.create({
      data: {
        affiliateId,
        referredUserId,
        referralCode,
        serviceId,
        firstOrderPaid: false,
      },
    });

    this.logger.log(`Tracked referral: ${referredUserId} -> affiliate ${affiliateId}`);

    return this.mapReferralToDto(referral);
  }

  async getReferrals(affiliateId: string): Promise<ReferralResponseDto[]> {
    const referrals = await this.prisma.referral.findMany({
      where: { affiliateId },
      orderBy: { createdAt: 'desc' },
    });

    return referrals.map((r) => this.mapReferralToDto(r));
  }

  async getCommissions(affiliateId: string, status?: string): Promise<CommissionResponseDto[]> {
    const where: any = { affiliateId };
    if (status) {
      where.status = status;
    }

    const commissions = await this.prisma.affiliateCommission.findMany({
      where,
      orderBy: { createdAt: 'desc' },
    });

    return commissions.map((c) => this.mapCommissionToDto(c));
  }

  async getPayouts(affiliateId: string): Promise<PayoutResponseDto[]> {
    const payouts = await this.prisma.affiliatePayout.findMany({
      where: { affiliateId },
      orderBy: { periodEnd: 'desc' },
    });

    return payouts.map((p) => this.mapPayoutToDto(p));
  }

  async getAffiliateStats(affiliateId: string): Promise<AffiliateStatsDto> {
    const affiliate = await this.prisma.affiliate.findUnique({
      where: { id: affiliateId },
      include: {
        referrals: true,
        commissions: true,
        payouts: {
          where: { status: 'pending' },
          orderBy: { periodEnd: 'desc' },
          take: 1,
        },
      },
    });

    if (!affiliate) {
      throw new NotFoundException(`Affiliate not found: ${affiliateId}`);
    }

    // Flat totals add currencies together and are kept only for the existing
    // response shape; `balances` is the figure to read and to show.
    const pendingCommissions = affiliate.commissions
      .filter((c) => c.status === 'pending' || c.status === 'earned')
      .reduce((sum, c) => sum.plus(c.amount), new Decimal(0));

    return {
      totalReferrals: affiliate.referrals.length,
      totalCommissions: affiliate.totalEarned.toString(),
      pendingCommissions: pendingCommissions.toFixed(4),
      paidCommissions: affiliate.totalPaid.toString(),
      balances: await currencyBalances(this.prisma, affiliateId),
      upcomingPayout: affiliate.payouts[0] ? this.mapPayoutToDto(affiliate.payouts[0]) : undefined,
    };
  }

  /**
   * Get affiliate tree (downline) with nested children
   */
  async getAffiliateTree(affiliateId: string, maxDepth = 10) {
    const affiliate = await this.prisma.affiliate.findUnique({
      where: { id: affiliateId },
      include: {
        childAffiliates: {
          include: {
            _count: { select: { referrals: true } },
          },
        },
        _count: { select: { referrals: true } },
      },
    });

    if (!affiliate) {
      throw new NotFoundException(`Affiliate not found: ${affiliateId}`);
    }

    const buildTree = async (aff: any, depth: number): Promise<any> => {
      if (depth >= maxDepth) return { ...this.mapAffiliateToDto(aff), children: [] };

      const children = await this.prisma.affiliate.findMany({
        where: { parentAffiliateId: aff.id },
        include: { _count: { select: { referrals: true } } },
      });

      const childTrees = await Promise.all(children.map((child) => buildTree(child, depth + 1)));

      return {
        ...this.mapAffiliateToDto(aff),
        totalReferrals: aff._count?.referrals || 0,
        children: childTrees,
      };
    };

    return buildTree(affiliate, 0);
  }

  /** Every user id in an affiliate's downline: `affiliate-qualification`. */
  private getDownlineUserIds(affiliateId: string, db: any = this.prisma): Promise<string[]> {
    return this.qualification.getDownlineUserIds(affiliateId, db);
  }

  // ─── Balance & Withdrawal ─────────────────────────────────

  /** Balance, per currency, off the commission ledger: `affiliate-withdrawals`. */
  async getBalance(affiliateId: string) {
    return this.withdrawals.getBalance(affiliateId);
  }

  async requestWithdrawal(affiliateId: string, amount?: MoneyInput | null, currency?: string) {
    return this.withdrawals.requestWithdrawal(affiliateId, amount, currency);
  }

  /**
   * Process multi-level commissions when an order is paid: `affiliate-commissions`.
   * `tx` is the fulfilment transaction and is passed on as it came.
   */
  async processMultiLevelCommissions(
    orderId: string,
    userId: string,
    amount: MoneyInput | null | undefined,
    currency: string,
    serviceId?: string,
    tx?: any,
  ): Promise<void> {
    return this.commissions.processMultiLevelCommissions(
      orderId,
      userId,
      amount,
      currency,
      serviceId,
      tx,
    );
  }

  private mapAffiliateToDto(affiliate: any): AffiliateResponseDto {
    return mapAffiliateToDto(affiliate, this.baseUrl);
  }

  private mapReferralToDto(referral: any): ReferralResponseDto {
    return mapReferralToDto(referral);
  }

  private mapCommissionToDto(commission: any): CommissionResponseDto {
    return mapCommissionToDto(commission);
  }

  private mapPayoutToDto(payout: any): PayoutResponseDto {
    return mapPayoutToDto(payout);
  }
}
