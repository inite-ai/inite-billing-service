import { BadRequestException, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { AccessStore } from '../../access/access-store';
import { SecurityEventsService } from '../../security-events/security-events.service';

/**
 * PROBLEM_LEGACY_MEMBERS: whether an error still carries the members it had
 * before it was a problem document.
 *
 *  - `on`   `statusCode`, `message` and `error` are in the body beside the
 *           problem's members, with the values they always had (default).
 *  - `off`  the three are left out. Everything else is the same: the status,
 *           the content type, the problem's members, and what a refusal
 *           carried besides (`reason`, `required`, `available`, `quota`...).
 *
 * WHY A SWITCH. Taking the three out breaks any caller that still reads
 * them, and that is found out in production. A runtime setting, changed by
 * an operator in the admin console (PUT /v1/admin/problems/settings) and
 * stored where every instance reads it, puts them back within REFRESH_MS
 * without a deploy.
 *
 * The paths of another protocol (`PROTOCOL_PATHS`: MCP, OAuth metadata,
 * provider webhooks, x402) never were problem documents and are the same in
 * both modes.
 *
 * An error is answered without waiting for the store: `legacyMembers()` is
 * synchronous, answers from the value in hand and starts a re-read in the
 * background once that value is older than REFRESH_MS. A process that has
 * read nothing yet, or cannot read, answers with the members on: the body
 * that works for every caller.
 */
export const PROBLEM_LEGACY_MEMBERS_MODES = ['on', 'off'] as const;
export type ProblemLegacyMembers = (typeof PROBLEM_LEGACY_MEMBERS_MODES)[number];
export const DEFAULT_PROBLEM_LEGACY_MEMBERS: ProblemLegacyMembers = 'on';

/** The members `off` leaves out. */
export const LEGACY_MEMBERS = ['statusCode', 'message', 'error'] as const;

export interface ProblemSettings {
  legacyMembers: ProblemLegacyMembers;
  updatedAt: string | null;
}

const SETTINGS_KEY = 'problem:settings';
const REFRESH_MS = 15_000;

const isMode = (value: unknown): value is ProblemLegacyMembers =>
  typeof value === 'string' && (PROBLEM_LEGACY_MEMBERS_MODES as readonly string[]).includes(value);

/** Stored settings as they may be used: anything malformed is the default. */
export function parseProblemSettings(raw: string | null): ProblemSettings {
  const fallback: ProblemSettings = {
    legacyMembers: DEFAULT_PROBLEM_LEGACY_MEMBERS,
    updatedAt: null,
  };
  if (!raw) return fallback;
  try {
    const stored = JSON.parse(raw);
    if (!stored || typeof stored !== 'object') return fallback;
    return {
      legacyMembers: isMode(stored.legacyMembers)
        ? stored.legacyMembers
        : DEFAULT_PROBLEM_LEGACY_MEMBERS,
      updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
    };
  } catch {
    return fallback;
  }
}

@Injectable()
export class ProblemSettingsService implements OnModuleInit {
  private readonly logger = new Logger(ProblemSettingsService.name);
  private cached: ProblemSettings = parseProblemSettings(null);
  private readAt = 0;
  private reading: Promise<void> | null = null;

  // Optional for a test that builds the service by hand; the application
  // always provides it (SecurityEventsModule is global).
  constructor(
    private readonly store: AccessStore,
    @Optional() private readonly securityEvents?: SecurityEventsService,
  ) {}

  /** Read once at start, so the first error after a restart is already right. */
  onModuleInit(): void {
    this.refresh();
  }

  /** Whether an error body carries `statusCode`, `message` and `error`. Never throws, never waits. */
  legacyMembers(): boolean {
    this.refresh();
    return this.cached.legacyMembers !== 'off';
  }

  /** The settings, read from the store now (the admin page asks rarely and wants the truth). */
  async current(): Promise<ProblemSettings> {
    this.readAt = Date.now();
    await this.read();
    return this.cached;
  }

  private refresh(): void {
    if (this.reading || Date.now() - this.readAt < REFRESH_MS) return;
    // Stamped before the read: a store that is slow or down is asked once per
    // REFRESH_MS, not once per error.
    this.readAt = Date.now();
    this.reading = this.read().finally(() => (this.reading = null));
  }

  private async read(): Promise<void> {
    try {
      this.cached = parseProblemSettings(await this.store.get(SETTINGS_KEY));
    } catch (error: any) {
      // The last value read stays.
      this.logger.warn(`problem settings could not be read: ${error?.name ?? 'Error'}`);
    }
  }

  async update(change: { legacyMembers?: unknown }): Promise<ProblemSettings> {
    if (!isMode(change.legacyMembers)) {
      throw new BadRequestException(
        `legacyMembers is one of: ${PROBLEM_LEGACY_MEMBERS_MODES.join(', ')}`,
      );
    }
    const next: ProblemSettings = {
      legacyMembers: change.legacyMembers,
      updatedAt: new Date().toISOString(),
    };
    // Recorded as `setting.changed`, old and new, with the write: a change
    // that cannot be recorded is not made.
    const write = () => this.store.set(SETTINGS_KEY, JSON.stringify(next));
    if (this.securityEvents) {
      const before = parseProblemSettings(await this.store.get(SETTINGS_KEY));
      await this.securityEvents.withChange(
        {
          event: 'setting.changed',
          key: 'PROBLEM_LEGACY_MEMBERS',
          old: before.legacyMembers,
          new: next.legacyMembers,
        },
        write,
      );
    } else {
      await write();
    }
    this.cached = next;
    this.readAt = Date.now();
    // The one line about this setting. Which callers still read the old
    // members is not looked for in their requests: it is known from reading
    // their code (docs/problems.md).
    this.logger.warn(`PROBLEM_LEGACY_MEMBERS set: ${next.legacyMembers}`);
    return next;
  }
}
