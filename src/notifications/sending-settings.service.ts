import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { AccessStore } from '../access/access-store';
import { SecurityEventsService } from '../security-events/security-events.service';

/**
 * Whether this installation sends anything to its customers. Two runtime
 * settings, changed by an operator (PUT /v1/admin/notifications/settings)
 * and stored where every instance reads them:
 *
 *  - NOTIFICATIONS_EMAIL_ENABLED: outgoing email. Off: a queued email is
 *    marked `skipped` (`email_disabled`) and nothing is handed to the mail
 *    provider.
 *  - OUTREACH_ENABLED: the outreach sweep (abandoned checkout, dunning,
 *    win-back, trial ending). Off: the sweep queues nothing and a message
 *    already queued is skipped as `kill_switch`.
 *
 * Both are off until an operator turns them on, as they were when they were
 * environment variables of the same names. Those variables are no longer
 * read.
 *
 * WHY A RUNTIME SETTING. Both are kill switches: the moment one is needed
 * (a bad template, a provider incident) is not the moment for a deploy.
 *
 * Everything that asks is a queue worker, a cron or an operator's request,
 * so the answer is awaited: a value older than REFRESH_MS is read again
 * first. When the store cannot be read the last value read stands; a process
 * that has read nothing yet has no answer and throws, so a queued job is
 * tried again and not written off as skipped on a default.
 */
export interface SendingSettings {
  emailEnabled: boolean;
  outreachEnabled: boolean;
  updatedAt: string | null;
}

export const DEFAULT_SENDING: Pick<SendingSettings, 'emailEnabled' | 'outreachEnabled'> = {
  emailEnabled: false,
  outreachEnabled: false,
};

/** The fields, with the name each is recorded and documented under. */
export const SENDING_SETTING_KEYS = {
  emailEnabled: 'NOTIFICATIONS_EMAIL_ENABLED',
  outreachEnabled: 'OUTREACH_ENABLED',
} as const;
type SendingField = keyof typeof SENDING_SETTING_KEYS;
export const SENDING_FIELDS = Object.keys(SENDING_SETTING_KEYS) as SendingField[];

const SETTINGS_KEY = 'sending:settings';
const REFRESH_MS = 15_000;

/** Stored settings as they may be used: a field that is not a boolean is its default. */
export function parseSendingSettings(raw: string | null): SendingSettings {
  const fallback: SendingSettings = { ...DEFAULT_SENDING, updatedAt: null };
  if (!raw) return fallback;
  try {
    const stored = JSON.parse(raw);
    if (!stored || typeof stored !== 'object') return fallback;
    return {
      emailEnabled:
        typeof stored.emailEnabled === 'boolean'
          ? stored.emailEnabled
          : DEFAULT_SENDING.emailEnabled,
      outreachEnabled:
        typeof stored.outreachEnabled === 'boolean'
          ? stored.outreachEnabled
          : DEFAULT_SENDING.outreachEnabled,
      updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
    };
  } catch {
    return fallback;
  }
}

@Injectable()
export class SendingSettingsService {
  private readonly logger = new Logger(SendingSettingsService.name);
  private cached: SendingSettings | null = null;
  private readAt = 0;
  private reading: Promise<SendingSettings> | null = null;

  // Optional for a test that builds the service by hand; the application
  // always provides it (SecurityEventsModule is global).
  constructor(
    private readonly store: AccessStore,
    @Optional() private readonly securityEvents?: SecurityEventsService,
  ) {}

  /** Whether email is handed to the mail provider. Throws when it has never been readable. */
  async emailEnabled(): Promise<boolean> {
    return (await this.inForce()).emailEnabled;
  }

  /** Whether outreach messages are queued and sent. Throws when it has never been readable. */
  async outreachEnabled(): Promise<boolean> {
    return (await this.inForce()).outreachEnabled;
  }

  /** The settings, read from the store now (the admin page asks rarely and wants the truth). */
  async current(): Promise<SendingSettings> {
    return this.keep(parseSendingSettings(await this.store.get(SETTINGS_KEY)));
  }

  private keep(settings: SendingSettings): SendingSettings {
    this.cached = settings;
    this.readAt = Date.now();
    return settings;
  }

  private async inForce(): Promise<SendingSettings> {
    if (this.cached && Date.now() - this.readAt < REFRESH_MS) return this.cached;
    // One read at a time: jobs that ask together share it.
    this.reading ??= this.current().finally(() => (this.reading = null));
    try {
      return await this.reading;
    } catch (error: any) {
      if (!this.cached) throw error;
      // The last value read stays, and the store is asked again in REFRESH_MS,
      // not by every job.
      this.readAt = Date.now();
      this.logger.warn(`sending settings could not be read: ${error?.name ?? 'Error'}`);
      return this.cached;
    }
  }

  /** Sets the switches named in `change`; the other stays as it is stored. */
  async update(change: Partial<Record<SendingField, unknown>>): Promise<SendingSettings> {
    const named = SENDING_FIELDS.filter((field) => change[field] !== undefined);
    if (named.length === 0) {
      throw new BadRequestException(`Name a setting: ${SENDING_FIELDS.join(', ')}`);
    }
    for (const field of named) {
      if (typeof change[field] !== 'boolean') {
        throw new BadRequestException(`${field} is true or false`);
      }
    }
    // From the store, not from this process's copy: another instance may have
    // taken a change this one has not re-read yet.
    const before = parseSendingSettings(await this.store.get(SETTINGS_KEY));
    const next: SendingSettings = { ...before, updatedAt: new Date().toISOString() };
    for (const field of named) next[field] = change[field] as boolean;

    const changed = named.filter((field) => before[field] !== next[field]);
    const event = (field: SendingField) => ({
      event: 'setting.changed' as const,
      key: SENDING_SETTING_KEYS[field],
      old: before[field],
      new: next[field],
    });
    const write = () => this.store.set(SETTINGS_KEY, JSON.stringify(next));
    if (this.securityEvents && changed.length > 0) {
      // Recorded as `setting.changed`, old and new, with the write: a change
      // that cannot be recorded is not made. One record per switch.
      const [first, ...rest] = changed;
      const events = this.securityEvents;
      await events.withChange(event(first), async (tx: Prisma.TransactionClient) => {
        for (const field of rest) await events.recordChange(event(field), tx);
        await write();
      });
    } else {
      await write();
    }
    this.keep(next);
    this.logger.warn(
      `sending settings set: ${SENDING_FIELDS.map((f) => `${SENDING_SETTING_KEYS[f]}=${next[f]}`).join(' ')}`,
    );
    return next;
  }
}
