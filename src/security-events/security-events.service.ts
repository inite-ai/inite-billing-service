import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../common/services/prisma.service';
import type { ChangeEvent, SecurityEvent, SecurityEventRecord } from './catalogue';
import {
  connectSecurityEventSinks,
  emitSecurityEvent,
  resetSecurityEventSinks,
  writeSecurityEventLine,
} from './emit';
import { toSecurityEventRecord } from './security-event-record';
import { SecurityEventsStore } from './security-events.store';
import { configureIdentifierHashKey } from './scrub';
import { metrics } from '../metrics/metrics';

/**
 * The emitter as the application runs it. Two ways in, by the event's class
 * (catalogue.ts):
 *
 *  - `emit`: best effort. The line goes to stdout, the row is inserted
 *    without the caller waiting, and a failed insert is logged.
 *  - `withChange` / `recordChange`: the row is inserted in the same database
 *    transaction as the change it describes. If the row cannot be written the
 *    change does not happen; if the change fails there is no row.
 *
 * Code built without dependency injection (the guards' key lookup, the
 * exception filters) calls `emitSecurityEvent`; it reaches the same table
 * once this service exists.
 */
@Injectable()
export class SecurityEventsService implements OnModuleDestroy {
  private readonly logger = new Logger(SecurityEventsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: SecurityEventsStore,
    @Optional() config?: ConfigService,
  ) {
    // The key identifiers are hashed under is derived from a secret this
    // installation already has (scrub.ts): no new variable.
    const secret = config?.get<string>('KEY_SEAL_SECRET') || config?.get<string>('JWT_SECRET');
    if (secret) configureIdentifierHashKey(secret);
    connectSecurityEventSinks({
      persist: (record) => this.store.insert(record),
      persistFailed: (record, error) => this.persistFailed(record, error),
    });
  }

  onModuleDestroy(): void {
    resetSecurityEventSinks();
  }

  /** Best effort: never throws, never waits. */
  emit(event: SecurityEvent): void {
    emitSecurityEvent(event);
  }

  /**
   * Insert a change-class event inside a transaction the caller already has
   * open. Throws when the row cannot be written, which fails the transaction.
   * The line is written here, before the commit: prefer `withChange`, which
   * writes it after.
   */
  async recordChange(event: ChangeEvent, tx: Prisma.TransactionClient): Promise<void> {
    const record = toSecurityEventRecord(event);
    await this.store.insert(record, tx);
    writeSecurityEventLine(record);
  }

  /**
   * Run a change and record it as one unit. The event row is inserted first,
   * in a transaction; `change` runs inside it and should write through `tx`.
   * A change that is not a database write (a setting kept in Redis, a secret
   * handed to the operator) still runs inside: if the row cannot be written
   * it does not run, and if it throws the row is rolled back.
   *
   * `event` may be a function of what the change returned, for a row that
   * says what was changed from; it is then inserted after the change, still
   * inside the transaction.
   */
  async withChange<T>(
    event: ChangeEvent | ((result: T) => ChangeEvent),
    change: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    let record: SecurityEventRecord | null = null;
    const result = await this.prisma.$transaction(async (tx) => {
      if (typeof event !== 'function') {
        record = toSecurityEventRecord(event);
        await this.store.insert(record, tx);
        return change(tx);
      }
      const done = await change(tx);
      record = toSecurityEventRecord(event(done));
      await this.store.insert(record, tx);
      return done;
    });
    // After the commit: the line never tells of a change that was rolled back.
    if (record) writeSecurityEventLine(record);
    return result;
  }

  /** The line is already on stdout; the row is not. */
  private persistFailed(record: SecurityEventRecord, error: unknown): void {
    const message = error instanceof Error ? error.message.split('\n')[0] : 'unknown';
    metrics.securityEventWriteFailures.inc({ event: record.event });
    this.logger.warn(`security event not stored [${record.event}]: ${message}`);
  }
}
