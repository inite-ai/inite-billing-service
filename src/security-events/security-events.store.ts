import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../common/services/prisma.service';
import { VOLUME_EVENT_NAMES, type SecurityEventRecord } from './catalogue';

export interface SecurityEventFilters {
  event?: string;
  outcome?: string;
  reason?: string;
  /** A user id: the actor, or the person an agent acted for. */
  actor?: string;
  /** A client id or product code: the event's own, or the actor's. */
  client?: string;
  /** `METHOD /pattern`, or its beginning. */
  route?: string;
  since?: Date;
  until?: Date;
  /** The `nextCursor` of the page before: rows older than it. */
  cursor?: string;
  limit?: number;
}

export const MAX_PAGE_SIZE = 200;
export const DEFAULT_PAGE_SIZE = 50;

export function whereOf(filters: SecurityEventFilters): Prisma.SecurityEventWhereInput {
  const and: Prisma.SecurityEventWhereInput[] = [];
  if (filters.event) and.push({ event: filters.event });
  if (filters.outcome) and.push({ outcome: filters.outcome });
  if (filters.reason) and.push({ reason: filters.reason });
  if (filters.actor) {
    and.push({
      OR: [
        { actorUserId: filters.actor },
        { actorAgentId: filters.actor },
        { onBehalfOfUserId: filters.actor },
      ],
    });
  }
  if (filters.client) {
    and.push({ OR: [{ clientId: filters.client }, { actorClientId: filters.client }] });
  }
  if (filters.route) and.push({ route: { startsWith: filters.route } });
  if (filters.since) and.push({ ts: { gte: filters.since } });
  if (filters.until) and.push({ ts: { lte: filters.until } });
  if (filters.cursor) and.push({ id: { lt: BigInt(filters.cursor) } });
  return and.length > 0 ? { AND: and } : {};
}

/** A Prisma client or the client of an open transaction. */
type Db = Pick<Prisma.TransactionClient, 'securityEvent'>;

/** The `security_events` table: rows go in, are read by an operator, and age out. */
@Injectable()
export class SecurityEventsStore {
  constructor(private readonly prisma: PrismaService) {}

  /** One row. With `db`, inside that transaction: the row exists only if it commits. */
  async insert(record: SecurityEventRecord, db: Db = this.prisma): Promise<void> {
    await db.securityEvent.create({
      data: {
        ...record,
        details:
          record.details === null ? Prisma.DbNull : (record.details as Prisma.InputJsonValue),
      },
    });
  }

  /**
   * Newest first, by id (the order of insertion), at most 200 a page. The id
   * is a 64-bit number, returned as text; `nextCursor` is the id to pass as
   * `cursor` for the page after, null on the last page.
   */
  async list(filters: SecurityEventFilters) {
    const limit = Math.min(Math.max(filters.limit ?? DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE);
    const found = await this.prisma.securityEvent.findMany({
      where: whereOf(filters),
      orderBy: { id: 'desc' },
      take: limit + 1,
    });
    const rows = found.slice(0, limit).map((row) => ({ ...row, id: row.id.toString() }));
    return {
      rows,
      nextCursor: found.length > limit ? rows[rows.length - 1].id : null,
    };
  }

  /**
   * Remove what is older than its class is kept for (catalogue.ts). Both
   * cutoffs are always given: there is no call that removes rows without one.
   * A name the catalogue no longer lists counts as `change`: kept longer.
   */
  async prune(cutoffs: {
    change: Date;
    volume: Date;
  }): Promise<{ change: number; volume: number }> {
    const volume = await this.prisma.securityEvent.deleteMany({
      where: { ts: { lt: cutoffs.volume }, event: { in: VOLUME_EVENT_NAMES } },
    });
    const change = await this.prisma.securityEvent.deleteMany({
      where: { ts: { lt: cutoffs.change }, event: { notIn: VOLUME_EVENT_NAMES } },
    });
    return { change: change.count, volume: volume.count };
  }
}
