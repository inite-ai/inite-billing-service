import { Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../common/services/prisma.service';
import { CreditBalance, CreditUsage, Prisma } from '@prisma/client';
import { MeteringService } from './metering.service';
import { OutboxService } from '../outbox/outbox.service';
import { CreditAdmin } from './ledger/admin';
import { findOrCreateBalance } from './ledger/balances';
import { ConsumeInput, ConsumeResult, CreditCharges, TogetherContext } from './ledger/charges';
import { CreditGrants, GrantInput, PeriodResetInput, RevokeGrantInput } from './ledger/grants';
import { CreditHoldLedger, ReleaseHoldInput, SettleHoldInput } from './ledger/holds';
import type { ChargeTerms } from './ledger/pricing';

export { CREDIT_BALANCE_SORT } from './ledger/admin';
export { HOLD_KEY_PREFIX } from './ledger/holds';
export type { ConsumeInput, ConsumeResult, TogetherContext } from './ledger/charges';

/**
 * The credit ledger, as the rest of the service calls it.
 *
 * Every method here hands on to the part of the ledger that does the work,
 * with the same arguments and the same transaction (a method that takes `tx`
 * passes it on; one that does not opens its own where it always did):
 *
 * - `ledger/charges`  credits going out: consume, creditsFor, together, chargeByKey
 * - `ledger/holds`    how a hold ends: settleHold, releaseHold, releaseStaleHolds
 * - `ledger/grants`   credits coming in and taken back: grant, resetForPeriod, revokeGrant
 * - `ledger/admin`    the operator's correction and the lists: adminAdjust, getUsageHistory, listBalances
 * - `ledger/balances` the balance row: find or create, lock
 * - `ledger/pricing`, `ledger/arithmetic`  the checks and the bucket sums, without a database
 *
 * The parts are built here and not provided to Nest: they share this
 * service's logger, so the log lines keep its name, and nothing outside the
 * ledger can reach a part without going through the service.
 */
@Injectable()
export class CreditsService {
  private readonly logger = new Logger(CreditsService.name);
  private readonly charges: CreditCharges;
  private readonly holds: CreditHoldLedger;
  private readonly grants: CreditGrants;
  private readonly admin: CreditAdmin;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() meteringService: MeteringService | undefined,
    outbox: OutboxService,
  ) {
    this.charges = new CreditCharges(prisma, meteringService, this.logger);
    this.holds = new CreditHoldLedger(prisma, this.logger);
    this.grants = new CreditGrants(prisma, outbox, this.logger);
    this.admin = new CreditAdmin(prisma, this.logger);
  }

  /**
   * Get or create balance for user+service
   */
  async getBalance(userId: string, serviceId?: string): Promise<CreditBalance> {
    return findOrCreateBalance(this.prisma, userId, serviceId);
  }

  /**
   * Get all balances for a user
   */
  async getUserBalances(userId: string): Promise<CreditBalance[]> {
    return this.admin.getUserBalances(userId);
  }

  /**
   * Grant credits (on subscription payment or one-time purchase). Pass `tx`
   * to run inside an existing transaction; standalone, it opens its own.
   */
  async grant(data: GrantInput, tx?: Prisma.TransactionClient): Promise<CreditBalance> {
    return this.grants.grant(data, tx);
  }

  /**
   * Consume credits (called by external services via API): the legacy flat
   * `{ amount }`, or metered `{ featureCode, units, modelTier? }`.
   */
  async consume(data: ConsumeInput): Promise<ConsumeResult> {
    return this.charges.consume(data);
  }

  /** What a charge would cost in credits, by the same rules `consume` applies. */
  async creditsFor(data: ChargeTerms): Promise<number> {
    return this.charges.creditsFor(data);
  }

  /**
   * Several charges in one transaction, behind the locks of every balance
   * they touch; with `rollback` they are run for real and then undone.
   */
  async together<T>(
    accounts: Array<{ userId: string; serviceId?: string }>,
    work: (ctx: TogetherContext) => Promise<T>,
    options: { rollback?: boolean } = {},
  ): Promise<T> {
    return this.charges.together(accounts, work, options);
  }

  /**
   * The work a hold was taken for was done: the hold becomes the charge, for
   * `amount` when that is less than was held. False when no hold is open
   * under this key.
   */
  async settleHold(data: SettleHoldInput): Promise<boolean> {
    return this.holds.settleHold(data);
  }

  /** The charge made under a key, if there is one; an open hold is not one. */
  async chargeByKey(
    userId: string,
    idempotencyKey: string,
    scope?: { serviceId: string | undefined },
  ): Promise<{ metadata: Record<string, any>; createdAt: Date; amount: number } | null> {
    return this.charges.chargeByKey(userId, idempotencyKey, scope);
  }

  /** The work a hold was taken for was not done: put its credits back, once. */
  async releaseHold(data: ReleaseHoldInput): Promise<boolean> {
    return this.holds.releaseHold(data);
  }

  /** Give back the holds nobody settled or released that are older than `olderThanMs`. */
  async releaseStaleHolds(olderThanMs: number, limit = 200): Promise<number> {
    return this.holds.releaseStaleHolds(olderThanMs, limit);
  }

  /**
   * Start a credit period (on subscription payment): what is left of the last
   * period expires, purchased credits stay.
   */
  async resetForPeriod(
    data: PeriodResetInput,
    tx?: Prisma.TransactionClient,
  ): Promise<CreditBalance> {
    return this.grants.resetForPeriod(data, tx);
  }

  /**
   * Admin adjust credits (positive = add, negative = subtract)
   */
  async adminAdjust(data: {
    userId: string;
    serviceId?: string;
    amount: number;
    description: string;
    /** Run inside the adjustment's transaction: see `ledger/admin`. */
    withinAdjustment?: (tx: Prisma.TransactionClient) => Promise<void>;
  }): Promise<CreditBalance> {
    return this.admin.adminAdjust(data);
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
    return this.admin.getUsageHistory(userId, params);
  }

  /** Take back credits that an order paid for, because that order was refunded. */
  async revokeGrant(data: RevokeGrantInput, tx?: Prisma.TransactionClient): Promise<CreditBalance> {
    return this.grants.revokeGrant(data, tx);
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
    return this.admin.listBalances(params);
  }
}
