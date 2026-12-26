import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { RedisService } from '../common/redis/redis.service';
import { Prisma, MeteredFeature } from '@prisma/client';
import { PrismaService } from '../common/services/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';

import { QuotaEvaluation, evaluateQuotas, getWindowStart } from './metering/quotas';
import { getUsageBreakdown, getUsageByActor } from './metering/usage-reports';

export type { QuotaEvaluation } from './metering/quotas';

const FEATURE_CACHE_TTL_MS = 60 * 1000;

/**
 * Metered features and their quotas, as the credit ledger and the admin API
 * call them: resolving a feature and pricing its units, the soft-cap notice,
 * and the admin's features and quotas. Handed on:
 *
 * - `metering/quotas`         the window of a quota and the caps a consume would cross
 * - `metering/usage-reports`  usage summed by feature, day and actor
 */
@Injectable()
export class MeteringService {
  private readonly logger = new Logger(MeteringService.name);
  private readonly featureCache = new Map<string, { feature: MeteredFeature | null; at: number }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly notificationsService: NotificationsService,
  ) {}

  private getRedis(): Redis | null {
    return this.redis.client;
  }

  // ─── Feature resolution & pricing ───────────────────────────

  async resolveFeature(code: string): Promise<MeteredFeature> {
    const cached = this.featureCache.get(code);
    if (cached && Date.now() - cached.at < FEATURE_CACHE_TTL_MS) {
      if (!cached.feature) {
        throw new BadRequestException(`Unknown or inactive feature code: ${code}`);
      }
      return cached.feature;
    }
    const feature = await this.prisma.meteredFeature.findFirst({
      where: { code, isActive: true },
    });
    this.featureCache.set(code, { feature, at: Date.now() });
    if (!feature) {
      throw new BadRequestException(`Unknown or inactive feature code: ${code}`);
    }
    return feature;
  }

  computeCredits(feature: MeteredFeature, units: number, modelTier?: string): number {
    const tierRates = (feature.tierRates ?? {}) as Record<string, number>;
    const rate =
      modelTier && typeof tierRates[modelTier] === 'number'
        ? tierRates[modelTier]
        : Number(feature.creditsPerUnit);
    return Math.ceil(units * rate);
  }

  // ─── Quota windows ──────────────────────────────────────────

  async getWindowStart(
    tx: Prisma.TransactionClient,
    window: string,
    balanceId: string,
  ): Promise<Date> {
    return getWindowStart(tx, window, balanceId);
  }

  /**
   * Evaluate quotas inside the consume transaction (the caller holds a
   * row lock on the balance, serializing concurrent consumes).
   * Per-user quota rows override default (userId=null) rows for the same
   * (featureId, serviceId, window).
   */
  async evaluateQuotas(
    tx: Prisma.TransactionClient,
    input: {
      userId: string;
      serviceId?: string;
      balanceId: string;
      featureCode: string;
      featureId: string;
      unitsToAdd: number;
      creditsToAdd: number;
    },
  ): Promise<QuotaEvaluation> {
    return evaluateQuotas(tx, input, (t, window, balanceId) =>
      this.getWindowStart(t, window, balanceId),
    );
  }

  /**
   * Post-commit soft-cap warnings, deduped per (user, quota, window) via
   * Redis SETNX with TTL. Fire-and-forget — never blocks the consume path.
   */
  emitSoftCapWarnings(userId: string, warnings: QuotaEvaluation['softCapCrossed']): void {
    if (warnings.length === 0) return;
    void (async () => {
      for (const warning of warnings) {
        try {
          const redis = this.getRedis();
          if (redis) {
            const key = `quota-warn:${userId}:${warning.quotaId}:${warning.windowStart.toISOString()}`;
            const set = await redis.set(key, '1', 'EX', 40 * 86400, 'NX');
            if (set === null) continue; // already warned this window
          }
          await this.notificationsService.notify({
            userId,
            type: 'quota_warning',
            channels: ['in_app', 'email'],
            title:
              warning.usagePct >= 100
                ? 'Usage limit reached'
                : `You've used ${warning.usagePct}% of your usage limit`,
            body: `Your ${warning.featureCode ?? 'credit'} usage has reached ${warning.usagePct}% of the ${warning.window} limit. Once the limit is hit, further operations will be paused until it resets.`,
            metadata: { quotaId: warning.quotaId, usagePct: warning.usagePct },
          });
        } catch (error: any) {
          this.logger.warn(`Soft-cap warning failed: ${error.message}`);
        }
      }
    })();
  }

  // ─── Feature & quota CRUD (admin) ───────────────────────────

  async listFeatures(includeInactive = false) {
    return this.prisma.meteredFeature.findMany({
      where: includeInactive ? {} : { isActive: true },
      include: { service: { select: { id: true, code: true, name: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  async createFeature(data: {
    code: string;
    name: string;
    serviceId?: string;
    unit: string;
    creditsPerUnit: number;
    tierRates?: Record<string, number>;
    isActive?: boolean;
  }) {
    this.featureCache.delete(data.code);
    return this.prisma.meteredFeature.create({
      data: {
        code: data.code,
        name: data.name,
        serviceId: data.serviceId ?? null,
        unit: data.unit,
        creditsPerUnit: data.creditsPerUnit,
        tierRates: data.tierRates ?? {},
        isActive: data.isActive ?? true,
      },
    });
  }

  async updateFeature(
    id: string,
    data: Partial<{
      name: string;
      serviceId: string | null;
      unit: string;
      creditsPerUnit: number;
      tierRates: Record<string, number>;
      isActive: boolean;
    }>,
  ) {
    const updated = await this.prisma.meteredFeature.update({
      where: { id },
      data,
    });
    this.featureCache.delete(updated.code);
    return updated;
  }

  async deleteFeature(id: string) {
    const feature = await this.prisma.meteredFeature.delete({ where: { id } });
    this.featureCache.delete(feature.code);
    return feature;
  }

  async listQuotas(filters: { featureId?: string; userId?: string } = {}) {
    return this.prisma.featureQuota.findMany({
      where: {
        ...(filters.featureId ? { featureId: filters.featureId } : {}),
        ...(filters.userId ? { userId: filters.userId } : {}),
      },
      include: { feature: { select: { id: true, code: true, name: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  async createQuota(data: {
    featureId?: string;
    serviceId?: string;
    userId?: string;
    window: string;
    limitUnits?: number;
    limitCredits?: number;
    softCapPct?: number;
    overagePolicy?: string;
  }) {
    if (data.limitUnits == null && data.limitCredits == null) {
      throw new BadRequestException('At least one of limitUnits or limitCredits is required');
    }
    return this.prisma.featureQuota.create({
      data: {
        featureId: data.featureId ?? null,
        serviceId: data.serviceId ?? null,
        userId: data.userId ?? null,
        window: data.window,
        limitUnits: data.limitUnits ?? null,
        limitCredits: data.limitCredits ?? null,
        softCapPct: data.softCapPct ?? 80,
        overagePolicy: data.overagePolicy ?? 'block',
      },
    });
  }

  async updateQuota(
    id: string,
    data: Partial<{
      limitUnits: number | null;
      limitCredits: number | null;
      softCapPct: number;
      overagePolicy: string;
      isActive: boolean;
    }>,
  ) {
    return this.prisma.featureQuota.update({ where: { id }, data });
  }

  async deleteQuota(id: string) {
    return this.prisma.featureQuota.delete({ where: { id } });
  }

  // ─── Usage analytics ────────────────────────────────────────

  async getUsageBreakdown(params: {
    userId?: string;
    serviceId?: string;
    featureCode?: string;
    from?: Date;
    to?: Date;
    groupBy?: 'feature' | 'day' | 'service';
  }) {
    return getUsageBreakdown(this.prisma, params);
  }

  /**
   * Settled usage by who did it: `metadata.actorUserId`, which a service
   * charging an organisation's credits records for the person behind each
   * call. Usage with no actor is one row with `actorUserId: null`.
   */
  async getUsageByActor(params: {
    userId: string;
    serviceId?: string;
    featureCode?: string;
    from?: Date;
    to?: Date;
  }) {
    return getUsageByActor(this.prisma, params);
  }
}
