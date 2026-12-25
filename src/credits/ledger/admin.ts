import { Logger } from '@nestjs/common';
import { CreditBalance, CreditUsage } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { resolveOrderBy, SortWhitelist } from '../../common/helpers/sort';
import { adminDebitFromPeriod } from './arithmetic';
import { lockBalance } from './balances';

export const CREDIT_BALANCE_SORT: SortWhitelist = {
  updatedAt: ['updatedAt'],
  balance: ['balance'],
  userId: ['userId'],
};

/** The operator's side of the ledger: a manual correction, and the lists it is read by. */
export class CreditAdmin {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: Logger,
  ) {}

  /**
   * Get all balances for a user
   */
  async getUserBalances(userId: string): Promise<CreditBalance[]> {
    return this.prisma.creditBalance.findMany({
      where: { userId },
      include: { service: true },
    });
  }

  /**
   * Admin adjust credits (positive = add, negative = subtract)
   */
  async adminAdjust(data: {
    userId: string;
    serviceId?: string;
    amount: number;
    description: string;
  }): Promise<CreditBalance> {
    return this.prisma.$transaction(async (tx) => {
      const balance = await lockBalance(tx, data.userId, data.serviceId);

      // M5 fix: Check that negative adjustment doesn't result in balance < 0
      if (data.amount < 0 && balance.balance < Math.abs(data.amount)) {
        throw new Error(
          `Cannot adjust by ${data.amount}: current balance is ${balance.balance}. Adjustment would result in negative balance.`,
        );
      }

      const updateData: any = {};
      if (data.amount > 0) {
        updateData.balance = { increment: data.amount };
        updateData.totalGranted = { increment: data.amount };
      } else {
        updateData.balance = { decrement: Math.abs(data.amount) };
        updateData.totalUsed = { increment: Math.abs(data.amount) };
        // Purchased credits first; only the rest comes out of the period.
        const fromPeriod = adminDebitFromPeriod(
          balance.balance,
          balance.periodBalance,
          Math.abs(data.amount),
        );
        if (fromPeriod > 0) updateData.periodBalance = { decrement: fromPeriod };
      }

      const updated = await tx.creditBalance.update({
        where: { id: balance.id },
        data: updateData,
      });

      await tx.creditUsage.create({
        data: {
          creditBalanceId: balance.id,
          userId: data.userId,
          amount: data.amount,
          type: 'admin_adjust',
          description: data.description,
        },
      });

      this.logger.log(
        `Admin adjusted ${data.amount} credits for user ${data.userId} (service: ${data.serviceId ?? 'global'}): "${data.description}"`,
      );

      return updated;
    });
  }

  /**
   * Get usage history
   */
  async getUsageHistory(
    userId: string,
    params: {
      serviceId?: string;
      type?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<{ items: CreditUsage[]; total: number }> {
    const page = params.page || 1;
    const limit = params.limit || 20;
    const skip = (page - 1) * limit;

    const where: any = { userId };

    if (params.type) {
      where.type = params.type;
    }

    if (params.serviceId) {
      where.creditBalance = { serviceId: params.serviceId };
    }

    const [items, total] = await Promise.all([
      this.prisma.creditUsage.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: { creditBalance: { include: { service: true } } },
      }),
      this.prisma.creditUsage.count({ where }),
    ]);

    return { items, total };
  }

  /**
   * List all balances with filters (admin)
   */
  async listBalances(params: {
    userId?: string;
    serviceId?: string;
    page?: number;
    limit?: number;
    sortBy?: string;
    sortOrder?: string;
  }): Promise<{
    items: CreditBalance[];
    total: number;
    page: number;
    limit: number;
    pages: number;
  }> {
    const page = params.page || 1;
    const limit = Math.min(params.limit || 20, 100);
    const skip = (page - 1) * limit;

    const where: any = {};
    if (params.userId) where.userId = params.userId;
    if (params.serviceId) where.serviceId = params.serviceId;

    const [items, total] = await Promise.all([
      this.prisma.creditBalance.findMany({
        where,
        orderBy: resolveOrderBy(
          CREDIT_BALANCE_SORT,
          { updatedAt: 'desc' },
          params.sortBy,
          params.sortOrder,
        ),
        skip,
        take: limit,
        include: { service: true },
      }),
      this.prisma.creditBalance.count({ where }),
    ]);

    // `pages` was missing, so the admin had no way to know the list was cut at
    // twenty and rendered the first page as if it were the whole ledger.
    return { items, total, page, limit, pages: Math.ceil(total / limit) };
  }
}
