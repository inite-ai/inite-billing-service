import { BadRequestException, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { CreditBalance, CreditUsage, Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { resolveOrderBy, SortWhitelist } from '../../common/helpers/sort';
import { adminDebitFromPeriod } from './arithmetic';
import { lockBalance } from './balances';
import { BurnedGrant, burnByGrant } from './burns';

export const CREDIT_BALANCE_SORT: SortWhitelist = {
  updatedAt: ['updatedAt'],
  balance: ['balance'],
  userId: ['userId'],
};

/** The `code` of the problem a debit larger than the balance is refused with. */
export const ADJUST_EXCEEDS_BALANCE = 'adjust_exceeds_balance';

/** The most usage rows one page of the history holds, and how many it holds unasked. */
export const USAGE_HISTORY_MAX_LIMIT = 100;
export const USAGE_HISTORY_DEFAULT_LIMIT = 20;

/** A whole count from a caller, or the fallback when it is not a finite number. */
function count(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value !== 0
    ? Math.trunc(value)
    : fallback;
}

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
   * An operator's correction: a positive amount mints credits, a negative one
   * burns them.
   *
   * Both move `balance` and `totalGranted` together and leave `totalUsed`
   * alone, so `balance = totalGranted - totalUsed` holds and a correction
   * never reads as the customer's usage. A burn was counted in `totalUsed`
   * before; rows written then still are.
   *
   * A burn is capped by the balance, which is `totalGranted - totalUsed`, so
   * with `totalUsed >= 0` it cannot take `totalGranted` below zero.
   *
   * A burn names the grants whose credits it took (`metadata.burnedGrants`,
   * see `ledger/burns`), so a refund of one of them takes only what is left
   * of it and the burned credits do not leave the balance a second time.
   */
  async adminAdjust(data: {
    userId: string;
    serviceId?: string;
    amount: number;
    description: string;
    /**
     * Run inside the transaction, after the balance and the ledger row are
     * written: for a row that must exist exactly when the adjustment does.
     * Throwing rolls the adjustment back.
     */
    withinAdjustment?: (tx: Prisma.TransactionClient) => Promise<void>;
  }): Promise<CreditBalance> {
    const { amount } = data;
    // Checked here and not only in the DTOs: callers inside the service reach
    // the ledger without one. Before the lock, which creates a missing balance.
    if (!Number.isInteger(amount)) {
      throw new BadRequestException('amount must be a whole number of credits');
    }
    if (amount === 0) {
      throw new BadRequestException('amount must not be zero');
    }

    return this.prisma.$transaction(async (tx) => {
      const balance = await lockBalance(tx, data.userId, data.serviceId);

      if (amount < 0 && balance.balance < -amount) {
        throw new HttpException(
          {
            statusCode: HttpStatus.CONFLICT,
            code: ADJUST_EXCEEDS_BALANCE,
            message: `Cannot adjust by ${amount}: the balance is ${balance.balance} and does not cover it. The adjustment would leave a negative balance.`,
            balance: balance.balance,
            requested: amount,
          },
          HttpStatus.CONFLICT,
        );
      }

      const updateData: Prisma.CreditBalanceUpdateInput = {};
      let burnedGrants: BurnedGrant[] = [];
      if (amount > 0) {
        updateData.balance = { increment: amount };
        updateData.totalGranted = { increment: amount };
      } else {
        const debit = -amount;
        updateData.balance = { decrement: debit };
        updateData.totalGranted = { decrement: debit };
        // Purchased credits first; only the rest comes out of the period.
        const fromPeriod = adminDebitFromPeriod(balance.balance, balance.periodBalance, debit);
        if (fromPeriod > 0) updateData.periodBalance = { decrement: fromPeriod };
        burnedGrants = await burnByGrant(tx, balance.id, debit - fromPeriod, fromPeriod);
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
          ...(burnedGrants.length > 0 ? { metadata: { burnedGrants: [...burnedGrants] } } : {}),
        },
      });
      if (data.withinAdjustment) await data.withinAdjustment(tx);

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
    // Capped here and not only in a controller: not every caller caps it.
    const page = Math.max(count(params.page, 1), 1);
    const limit = Math.min(
      Math.max(count(params.limit, USAGE_HISTORY_DEFAULT_LIMIT), 1),
      USAGE_HISTORY_MAX_LIMIT,
    );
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
