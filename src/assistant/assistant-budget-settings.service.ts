import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { AccessStore } from '../access/access-store';

/**
 * The limits of the assistant chat's budget (assistant-budget.service.ts):
 * how many requests a person may make in an hour and in a day, and how many
 * model tokens their turns may use in a day, with a stricter set for a demo
 * session.
 *
 * WHY A RUNTIME SETTING. The right numbers are found by watching use, and a
 * limit that turns out wrong (too tight for an operator at work, too loose
 * under abuse) has to be changed at once. An operator changes it in the
 * admin console (PUT /v1/admin/assistant/budget); it is stored where every
 * instance reads it and reaches them within REFRESH_MS, without a deploy.
 *
 * 0 is a limit like any other: it refuses every request it applies to.
 *
 * A request never waits for the settings: `limits()` is synchronous, answers
 * from the value in hand and starts a re-read in the background once that
 * value is older than REFRESH_MS. A process that has read nothing yet, or
 * cannot read, uses the defaults.
 */
export interface AssistantBudgetLimits {
  /** Chat requests a signed-in person may make in a clock hour. */
  requestsPerHour: number;
  /** The same, in a day (UTC). */
  requestsPerDay: number;
  /** Model tokens (input and output) a person's turns may use in a day (UTC). */
  tokensPerDay: number;
  /** A demo persona is one account shared by every visitor: its hour. */
  demoRequestsPerHour: number;
  demoRequestsPerDay: number;
  demoTokensPerDay: number;
  /** Requests one network address may make in an hour through demo sessions. */
  demoAddressRequestsPerHour: number;
}

export const DEFAULT_ASSISTANT_BUDGET: AssistantBudgetLimits = {
  requestsPerHour: 30,
  requestsPerDay: 200,
  tokensPerDay: 300_000,
  demoRequestsPerHour: 10,
  demoRequestsPerDay: 50,
  demoTokensPerDay: 50_000,
  demoAddressRequestsPerHour: 5,
};

/** The most each limit may be set to. */
export const ASSISTANT_BUDGET_MAX: AssistantBudgetLimits = {
  requestsPerHour: 100_000,
  requestsPerDay: 1_000_000,
  tokensPerDay: 1_000_000_000,
  demoRequestsPerHour: 100_000,
  demoRequestsPerDay: 1_000_000,
  demoTokensPerDay: 1_000_000_000,
  demoAddressRequestsPerHour: 100_000,
};

export const ASSISTANT_BUDGET_FIELDS = Object.keys(
  DEFAULT_ASSISTANT_BUDGET,
) as (keyof AssistantBudgetLimits)[];

export interface AssistantBudgetSettings {
  limits: AssistantBudgetLimits;
  updatedAt: string | null;
}

const SETTINGS_KEY = 'assistant:budget:settings';
const REFRESH_MS = 15_000;

const isLimit = (field: keyof AssistantBudgetLimits, value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= ASSISTANT_BUDGET_MAX[field];

/** Stored settings as they may be used: a limit that is malformed is its default. */
export function parseAssistantBudgetSettings(raw: string | null): AssistantBudgetSettings {
  const fallback: AssistantBudgetSettings = {
    limits: { ...DEFAULT_ASSISTANT_BUDGET },
    updatedAt: null,
  };
  if (!raw) return fallback;
  try {
    const stored = JSON.parse(raw);
    if (!stored || typeof stored !== 'object') return fallback;
    const given = stored.limits && typeof stored.limits === 'object' ? stored.limits : {};
    const limits = { ...DEFAULT_ASSISTANT_BUDGET };
    for (const field of ASSISTANT_BUDGET_FIELDS) {
      if (isLimit(field, given[field])) limits[field] = given[field];
    }
    return { limits, updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null };
  } catch {
    return fallback;
  }
}

@Injectable()
export class AssistantBudgetSettingsService implements OnModuleInit {
  private readonly logger = new Logger(AssistantBudgetSettingsService.name);
  private cached: AssistantBudgetSettings = parseAssistantBudgetSettings(null);
  private readAt = 0;
  private reading: Promise<void> | null = null;

  constructor(private readonly store: AccessStore) {}

  /** Read once at start, so the first request after a restart has the stored limits. */
  onModuleInit(): void {
    this.refresh();
  }

  /** The limits in force. Never throws, never waits. */
  limits(): AssistantBudgetLimits {
    this.refresh();
    return this.cached.limits;
  }

  /** The settings, read from the store now (the admin page asks rarely and wants the truth). */
  async current(): Promise<AssistantBudgetSettings> {
    this.readAt = Date.now();
    await this.read();
    return this.cached;
  }

  private refresh(): void {
    if (this.reading || Date.now() - this.readAt < REFRESH_MS) return;
    // Stamped before the read: a store that is slow or down is asked once per
    // REFRESH_MS, not once per request.
    this.readAt = Date.now();
    this.reading = this.read().finally(() => (this.reading = null));
  }

  private async read(): Promise<void> {
    try {
      this.cached = parseAssistantBudgetSettings(await this.store.get(SETTINGS_KEY));
    } catch (error: any) {
      // The last value read stays.
      this.logger.warn(`assistant budget settings could not be read: ${error?.name ?? 'Error'}`);
    }
  }

  /** Sets the limits named in `change`; the others stay as they are stored. */
  async update(change: Partial<Record<keyof AssistantBudgetLimits, unknown>>): Promise<void> {
    const named = ASSISTANT_BUDGET_FIELDS.filter((field) => change[field] !== undefined);
    if (named.length === 0) {
      throw new BadRequestException(`Name a limit: ${ASSISTANT_BUDGET_FIELDS.join(', ')}`);
    }
    for (const field of named) {
      if (!isLimit(field, change[field])) {
        throw new BadRequestException(
          `${field} is a whole number from 0 to ${ASSISTANT_BUDGET_MAX[field]}`,
        );
      }
    }
    // From the store, not from this process's copy: another instance may have
    // taken a change this one has not re-read yet.
    const stored = parseAssistantBudgetSettings(await this.store.get(SETTINGS_KEY));
    const limits = { ...stored.limits };
    for (const field of named) limits[field] = change[field] as number;
    const next: AssistantBudgetSettings = { limits, updatedAt: new Date().toISOString() };
    await this.store.set(SETTINGS_KEY, JSON.stringify(next));
    this.cached = next;
    this.readAt = Date.now();
    this.logger.warn(
      `assistant budget set: ${ASSISTANT_BUDGET_FIELDS.map((f) => `${f}=${limits[f]}`).join(' ')}`,
    );
  }
}
