import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { CreditUsage, Prisma } from '@prisma/client';
import { PrismaService } from '../common/services/prisma.service';
import { CreditsService, HOLD_KEY_PREFIX } from './credits.service';
import { MeteringService } from './metering.service';
import { chargedOnTheseTerms } from './ledger/pricing';

export const HOLD_TTL_DEFAULT_SECONDS = 300;
export const HOLD_TTL_MAX_SECONDS = 3600;

/**
 * The stable codes of the holds API, in `code` of every refusal. A caller
 * branches on these, never on a message.
 */
/** The same idempotency key, sent for a hold on other terms. */
function keyReused(): ConflictException {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    code: 'idempotency_key_reused',
    message: 'This idempotencyKey was already used for a different hold. Use a new key.',
  });
}

export const HOLD_ERRORS = {
  INSUFFICIENT_CREDITS: 'INSUFFICIENT_CREDITS',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  HOLD_NOT_FOUND: 'HOLD_NOT_FOUND',
  HOLD_RELEASED: 'HOLD_RELEASED',
  HOLD_EXPIRED: 'HOLD_EXPIRED',
  HOLD_SETTLED: 'HOLD_SETTLED',
  HOLD_IN_PROGRESS: 'HOLD_IN_PROGRESS',
} as const;

/** Keys this module writes into a hold's metadata; a caller's metadata cannot set them. */
const RESERVED_METADATA = [
  'heldFromPeriod',
  'heldInPeriod',
  'holdExpiresAt',
  'held',
  'released',
  'releaseReason',
  'releasedAt',
  'settledAt',
  'capped',
];

export type HoldStatus = 'held' | 'settled' | 'released' | 'expired';

export interface HoldView {
  holdId: string;
  status: HoldStatus;
  userId: string;
  featureCode: string | null;
  modelTier: string | null;
  /** What was held, in credits. */
  amount: number;
  expiresAt: string;
  createdAt: string;
  /** Once settled: what was charged. */
  charged?: number;
  /** Once settled or released: what went back to the balance. */
  released?: number;
}

const storedKey = (serviceId: string, key: string) => `${HOLD_KEY_PREFIX}${serviceId}:${key}`;

/**
 * Reserve before an LLM call, settle by what it actually used.
 *
 * A hold is a `CreditUsage` row of type `hold` (the same one the MCP gateway
 * takes, see CreditsService.consume with `hold`): its credits leave the
 * balance at once, so a parallel hold cannot spend them again — the balance
 * row lock in `consume` serialises them. Settling turns the row into the
 * `consume` charge (same id, which is the `usageId`); releasing and expiry
 * keep it as a `release` of zero credits, so every later call on the hold id
 * has an answer.
 *
 * Holds belong to the service that took them: the key is namespaced by
 * service, the balance is the service's own, and a hold id from another
 * service reads as not found.
 *
 * No overage: a settle for more than was held charges what was held and says
 * `capped: true`. The caller sized the hold; the customer never pays more
 * than was reserved against their balance.
 */
@Injectable()
export class CreditHoldsService {
  private readonly logger = new Logger(CreditHoldsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly credits: CreditsService,
    private readonly metering: MeteringService,
  ) {}

  async create(data: {
    serviceId: string;
    userId: string;
    idempotencyKey: string;
    featureCode?: string;
    units?: number;
    amount?: number;
    modelTier?: string;
    ttlSeconds?: number;
    description?: string;
    metadata?: Record<string, unknown>;
  }): Promise<HoldView & { balanceAfterHold: number; replayed?: boolean }> {
    if ((data.amount === undefined) === (data.featureCode === undefined)) {
      throw new BadRequestException('Send either amount or featureCode with units');
    }
    const ttl = data.ttlSeconds ?? HOLD_TTL_DEFAULT_SECONDS;
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > HOLD_TTL_MAX_SECONDS) {
      throw new BadRequestException(`ttlSeconds is 1 to ${HOLD_TTL_MAX_SECONDS}`);
    }
    const key = storedKey(data.serviceId, data.idempotencyKey);

    // A retry of a create that got through: the hold it made, in whatever
    // state it is now. A new hold needs a new key.
    const amount = await this.credits.creditsFor(data);
    const earlier = await this.findByKey(data.userId, key);
    if (earlier) {
      // The key again for another hold is not a retry: answering it with the
      // earlier hold would let the caller work against credits it never held.
      if (!chargedOnTheseTerms(earlier, data, amount)) throw keyReused();
      return this.replay(earlier);
    }

    const expiresAt = new Date(Date.now() + ttl * 1000);
    const callerMetadata = Object.fromEntries(
      Object.entries(data.metadata ?? {}).filter(([k]) => !RESERVED_METADATA.includes(k)),
    );
    const result = await this.credits.consume({
      userId: data.userId,
      serviceId: data.serviceId,
      ...(data.featureCode
        ? { featureCode: data.featureCode, units: data.units, modelTier: data.modelTier }
        : { amount: data.amount }),
      description: data.description,
      metadata: { ...callerMetadata, held: amount, holdExpiresAt: expiresAt.toISOString() },
      idempotencyKey: key,
      hold: true,
    });

    if (result.conflict) throw keyReused();
    if (!result.success && !result.pending) {
      if (result.quota) {
        throw new HttpException(
          {
            statusCode: HttpStatus.FORBIDDEN,
            code: HOLD_ERRORS.QUOTA_EXCEEDED,
            message: 'Quota exceeded',
            quota: result.quota,
          },
          HttpStatus.FORBIDDEN,
        );
      }
      throw new HttpException(
        {
          statusCode: HttpStatus.PAYMENT_REQUIRED,
          code: HOLD_ERRORS.INSUFFICIENT_CREDITS,
          message: 'Insufficient credits',
          required: amount,
          available: result.remainingBalance,
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }
    // Written by this call, or by a concurrent one with the same key: either
    // way the row under the key is the hold.
    const row = await this.findByKey(data.userId, key);
    if (!row) throw new ConflictException({ code: HOLD_ERRORS.HOLD_IN_PROGRESS });
    if (result.pending || result.replayed) return this.replay(row);
    return { ...this.view(row), balanceAfterHold: result.remainingBalance };
  }

  async get(serviceId: string, holdId: string): Promise<HoldView> {
    const row = await this.expireIfDue(await this.load(serviceId, holdId));
    return this.view(row);
  }

  async settle(
    serviceId: string,
    holdId: string,
    data: { units?: number; amount?: number; modelTier?: string },
  ): Promise<{
    holdId: string;
    usageId: string;
    charged: number;
    released: number;
    capped?: boolean;
    replayed?: boolean;
  }> {
    if (data.units !== undefined && data.amount !== undefined) {
      throw new BadRequestException('Send units or amount, not both');
    }
    const row = await this.expireIfDue(await this.load(serviceId, holdId));
    if (row.type === 'consume') return { ...this.settled(row), replayed: true };
    if (row.type === 'release') throw this.ended(row);

    const held = Math.abs(row.amount);
    let actual = held;
    if (data.amount !== undefined) {
      actual = data.amount;
    } else if (data.units !== undefined) {
      if (!row.featureCode) {
        throw new BadRequestException('This hold was taken by amount: settle it by amount');
      }
      const feature = await this.metering.resolveFeature(row.featureCode);
      actual = this.metering.computeCredits(
        feature,
        data.units,
        data.modelTier ?? row.modelTier ?? undefined,
      );
    }
    const capped = actual > held;

    await this.credits.settleHold({
      userId: row.userId,
      idempotencyKey: row.idempotencyKey!,
      amount: Math.min(actual, held),
      units: data.units,
      modelTier: data.modelTier,
    });
    // Whoever won — this settle, a concurrent one, a release — the row says.
    const after = await this.load(serviceId, holdId);
    if (after.type === 'release') throw this.ended(after);
    if (after.type !== 'consume')
      throw new ConflictException({ code: HOLD_ERRORS.HOLD_IN_PROGRESS });
    const meta = (after.metadata as Record<string, any> | null) ?? {};
    if (meta.settledAt === undefined) {
      await this.prisma.creditUsage.update({
        where: { id: after.id },
        data: {
          metadata: { ...meta, settledAt: new Date().toISOString(), ...(capped ? { capped } : {}) },
        },
      });
      if (capped) {
        this.logger.warn(
          `Hold ${holdId} settled for ${actual} credits but held ${held}: charged ${held}`,
        );
      }
      return { ...this.settled(after), ...(capped ? { capped } : {}) };
    }
    return { ...this.settled(after), replayed: true };
  }

  async release(
    serviceId: string,
    holdId: string,
  ): Promise<{ holdId: string; status: HoldStatus; released: number; replayed?: boolean }> {
    const row = await this.expireIfDue(await this.load(serviceId, holdId));
    if (row.type === 'consume') {
      throw new ConflictException({
        code: HOLD_ERRORS.HOLD_SETTLED,
        message: 'This hold was settled; a charge is not released',
      });
    }
    if (row.type === 'release') return { ...this.releasedView(row), replayed: true };
    await this.credits.releaseHold({
      userId: row.userId,
      idempotencyKey: row.idempotencyKey!,
      keep: { reason: 'released' },
    });
    const after = await this.load(serviceId, holdId);
    if (after.type === 'consume') {
      throw new ConflictException({ code: HOLD_ERRORS.HOLD_SETTLED });
    }
    if (after.type !== 'release')
      throw new ConflictException({ code: HOLD_ERRORS.HOLD_IN_PROGRESS });
    return this.releasedView(after);
  }

  /**
   * The balance as a service sees it: `available` is what a new hold or
   * consume can take now, `held` is what open holds have taken and may still
   * give back, `balance` is the two together. Holds past their expiry are
   * given back first.
   */
  async balance(serviceId: string, userId: string) {
    await this.releaseExpired({ userId });
    const row = await this.prisma.creditBalance.findFirst({ where: { userId, serviceId } });
    if (!row) return { userId, balance: 0, held: 0, available: 0, resetsAt: null };
    const open = await this.prisma.creditUsage.aggregate({
      where: { creditBalanceId: row.id, type: 'hold' },
      _sum: { amount: true },
    });
    const held = Math.abs(open._sum.amount ?? 0);
    return {
      userId,
      balance: row.balance + held,
      held,
      available: row.balance,
      resetsAt: row.resetsAt,
    };
  }

  /**
   * Gives back holds whose TTL passed: the caller died between the hold and
   * the settle. One customer's (lazily, on read) or anyone's (the sweep).
   */
  async releaseExpired(filter: { userId?: string } = {}, limit = 200): Promise<number> {
    const due = await this.prisma.$queryRaw<Array<{ user_id: string; idempotency_key: string }>>(
      Prisma.sql`
        SELECT user_id, idempotency_key FROM billing.credit_usages
        WHERE type = 'hold'
          AND idempotency_key LIKE ${`${HOLD_KEY_PREFIX}%`}
          AND (metadata->>'holdExpiresAt')::timestamptz < now()
          ${filter.userId ? Prisma.sql`AND user_id = ${filter.userId}` : Prisma.empty}
        ORDER BY created_at ASC
        LIMIT ${limit}
      `,
    );
    let released = 0;
    for (const hold of due) {
      const done = await this.credits.releaseHold({
        userId: hold.user_id,
        idempotencyKey: hold.idempotency_key,
        keep: { reason: 'expired' },
      });
      if (done) released += 1;
    }
    if (released > 0) this.logger.log(`Released ${released} expired credit hold(s)`);
    return released;
  }

  // ─── helpers ────────────────────────────────────────────────

  private findByKey(userId: string, key: string) {
    return this.prisma.creditUsage.findFirst({ where: { userId, idempotencyKey: key } });
  }

  /** A hold of this service, or 404: another service's hold is not found either. */
  private async load(serviceId: string, holdId: string): Promise<CreditUsage> {
    const row = await this.prisma.creditUsage.findUnique({
      where: { id: holdId },
      include: { creditBalance: { select: { serviceId: true } } },
    });
    if (
      !row ||
      !row.idempotencyKey?.startsWith(storedKey(serviceId, '')) ||
      row.creditBalance?.serviceId !== serviceId ||
      !['hold', 'consume', 'release'].includes(row.type)
    ) {
      throw new NotFoundException({ code: HOLD_ERRORS.HOLD_NOT_FOUND, message: 'Hold not found' });
    }
    return row;
  }

  private async expireIfDue(row: CreditUsage): Promise<CreditUsage> {
    if (row.type !== 'hold' || !this.isExpired(row)) return row;
    await this.credits.releaseHold({
      userId: row.userId,
      idempotencyKey: row.idempotencyKey!,
      keep: { reason: 'expired' },
    });
    return (await this.prisma.creditUsage.findUnique({ where: { id: row.id } })) ?? row;
  }

  private isExpired(row: CreditUsage): boolean {
    const at = (row.metadata as Record<string, any> | null)?.holdExpiresAt;
    return typeof at === 'string' && new Date(at).getTime() <= Date.now();
  }

  private async replay(row: CreditUsage) {
    const fresh = await this.expireIfDue(row);
    const balance = await this.prisma.creditBalance.findUnique({
      where: { id: fresh.creditBalanceId },
      select: { balance: true },
    });
    return { ...this.view(fresh), balanceAfterHold: balance?.balance ?? 0, replayed: true };
  }

  private view(row: CreditUsage): HoldView {
    const meta = (row.metadata as Record<string, any> | null) ?? {};
    const held = Number.isInteger(meta.held) ? meta.held : Math.abs(row.amount);
    const status: HoldStatus =
      row.type === 'consume'
        ? 'settled'
        : row.type === 'release'
          ? meta.releaseReason === 'expired'
            ? 'expired'
            : 'released'
          : 'held';
    return {
      holdId: row.id,
      status,
      userId: row.userId,
      featureCode: row.featureCode,
      modelTier: row.modelTier,
      amount: held,
      expiresAt: String(meta.holdExpiresAt ?? ''),
      createdAt: row.createdAt.toISOString(),
      ...(status === 'settled'
        ? { charged: Math.abs(row.amount), released: held - Math.abs(row.amount) }
        : {}),
      ...(row.type === 'release' ? { released: Number(meta.released ?? held) } : {}),
    };
  }

  private settled(row: CreditUsage) {
    const v = this.view(row);
    const meta = (row.metadata as Record<string, any> | null) ?? {};
    return {
      holdId: row.id,
      usageId: row.id,
      charged: v.charged!,
      released: v.released!,
      ...(meta.capped ? { capped: true } : {}),
    };
  }

  private releasedView(row: CreditUsage) {
    const v = this.view(row);
    return { holdId: row.id, status: v.status, released: v.released ?? 0 };
  }

  private ended(row: CreditUsage): HttpException {
    const expired = (row.metadata as Record<string, any> | null)?.releaseReason === 'expired';
    return new ConflictException({
      code: expired ? HOLD_ERRORS.HOLD_EXPIRED : HOLD_ERRORS.HOLD_RELEASED,
      message: expired
        ? 'This hold expired and its credits went back; take a new hold'
        : 'This hold was released; take a new hold',
    });
  }
}
