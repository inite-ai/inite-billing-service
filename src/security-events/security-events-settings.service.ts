import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { AccessStore } from '../access/access-store';
import { SecurityEventsService } from './security-events.service';

/**
 * How long security events are kept. Two runtime settings, changed by an
 * operator (PUT /v1/admin/security-events/settings) and stored where every
 * instance reads them:
 *
 *  - SECURITY_EVENTS_RETENTION_DAYS: change-class events (operator actions,
 *    keys revealed and replaced, settings). Default 400.
 *  - SECURITY_EVENTS_VOLUME_RETENTION_DAYS: volume-class events (refusals,
 *    rejected keys, failed webhook signatures). Default 90.
 *
 * A stored value that is not a whole number of days between 1 and 3650 is
 * not obeyed: the default applies, so a damaged value cannot empty the table.
 */
export const DEFAULT_RETENTION_DAYS = 400;
export const DEFAULT_VOLUME_RETENTION_DAYS = 90;
export const MAX_RETENTION_DAYS = 3650;

export interface SecurityEventsSettings {
  retentionDays: number;
  volumeRetentionDays: number;
  updatedAt: string | null;
}

const SETTINGS_KEY = 'security-events:settings';

const isDays = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_RETENTION_DAYS;

/** Stored settings as they may be used: anything malformed is the default. */
export function parseSecurityEventsSettings(raw: string | null): SecurityEventsSettings {
  const fallback: SecurityEventsSettings = {
    retentionDays: DEFAULT_RETENTION_DAYS,
    volumeRetentionDays: DEFAULT_VOLUME_RETENTION_DAYS,
    updatedAt: null,
  };
  if (!raw) return fallback;
  try {
    const stored = JSON.parse(raw);
    if (!stored || typeof stored !== 'object') return fallback;
    return {
      retentionDays: isDays(stored.retentionDays) ? stored.retentionDays : DEFAULT_RETENTION_DAYS,
      volumeRetentionDays: isDays(stored.volumeRetentionDays)
        ? stored.volumeRetentionDays
        : DEFAULT_VOLUME_RETENTION_DAYS,
      updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
    };
  } catch {
    return fallback;
  }
}

@Injectable()
export class SecurityEventsSettingsService {
  private readonly logger = new Logger(SecurityEventsSettingsService.name);

  constructor(
    private readonly store: AccessStore,
    private readonly events: SecurityEventsService,
  ) {}

  /** The settings, read from the store now. Throws when the store cannot be read. */
  async current(): Promise<SecurityEventsSettings> {
    return parseSecurityEventsSettings(await this.store.get(SETTINGS_KEY));
  }

  async update(change: {
    retentionDays?: unknown;
    volumeRetentionDays?: unknown;
  }): Promise<SecurityEventsSettings> {
    for (const name of ['retentionDays', 'volumeRetentionDays'] as const) {
      if (change[name] !== undefined && !isDays(change[name])) {
        throw new BadRequestException(
          `${name} is a whole number of days from 1 to ${MAX_RETENTION_DAYS}`,
        );
      }
    }
    const before = await this.current();
    const next: SecurityEventsSettings = {
      retentionDays: (change.retentionDays as number | undefined) ?? before.retentionDays,
      volumeRetentionDays:
        (change.volumeRetentionDays as number | undefined) ?? before.volumeRetentionDays,
      updatedAt: new Date().toISOString(),
    };
    await this.events.withChange(
      {
        event: 'setting.changed',
        key: 'SECURITY_EVENTS_RETENTION',
        old: {
          retentionDays: before.retentionDays,
          volumeRetentionDays: before.volumeRetentionDays,
        },
        new: { retentionDays: next.retentionDays, volumeRetentionDays: next.volumeRetentionDays },
      },
      () => this.store.set(SETTINGS_KEY, JSON.stringify(next)),
    );
    this.logger.warn(
      `security event retention set: ${next.retentionDays}d change, ${next.volumeRetentionDays}d volume`,
    );
    return next;
  }
}
