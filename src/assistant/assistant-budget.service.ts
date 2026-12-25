import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { AccessStore } from '../access/access-store';
import { isDemoSession } from '../auth/demo-session';
import type { RequestUser } from '../auth/decorators/user.decorator';
import { AssistantBudgetSettingsService } from './assistant-budget-settings.service';

/**
 * What a signed-in person may spend on the assistant chat.
 *
 * WHY. A chat turn is a call to the model that the service pays for. The
 * route's only limit was the throttler's: ten a minute per network address,
 * counted in each instance's memory and before the caller is known. One
 * account behind several addresses, or several instances, was not bounded
 * at all, and the tokens a turn used were logged but never added up.
 *
 * Fixed windows in the shared store, keyed by the token's subject:
 *  - requests in the clock hour and in the day (UTC);
 *  - model tokens (input and output) in the day. A turn's tokens are known
 *    only when it ends, so the day's total is checked before a turn and
 *    added to after it: the turn that crosses the limit is the last one.
 *
 * A demo persona is one account every visitor shares, so it has limits of
 * its own, lower, and each network address has an hour's allowance within
 * them: one visitor cannot use up the persona's hour for the others.
 *
 * WHEN THE STORE DOES NOT ANSWER. A demo session is refused (503): nobody
 * is kept from their work, and an unmetered demo is the door abuse comes
 * through. Anyone else is let through with a warning in the log: a person
 * at work is not stopped because the counters cannot be read, and the
 * throttler's limit still holds.
 */
export const ASSISTANT_BUDGET_EXCEEDED = 'assistant_budget_exceeded';
export const ASSISTANT_BUDGET_UNAVAILABLE = 'assistant_budget_unavailable';

/** Which limit a refusal names, in its `limit` member. */
export type AssistantBudgetLimitName =
  'requests_per_hour' | 'requests_per_day' | 'tokens_per_day' | 'address_requests_per_hour';

const HOUR_S = 3600;
const DAY_S = 86_400;
/** How long to wait before asking again when the counters cannot be read. */
const UNAVAILABLE_RETRY_S = 30;

/** A refusal of the budget: the exception, and the seconds for `Retry-After`. */
export class AssistantBudgetRefusal extends HttpException {
  constructor(
    status: number,
    body: Record<string, unknown>,
    readonly retryAfterSeconds: number,
  ) {
    super(body, status);
  }
}

function exceeded(limit: AssistantBudgetLimitName, retryAfter: number): AssistantBudgetRefusal {
  const period = limit === 'requests_per_day' || limit === 'tokens_per_day' ? 'day' : 'hour';
  return new AssistantBudgetRefusal(
    HttpStatus.TOO_MANY_REQUESTS,
    {
      statusCode: HttpStatus.TOO_MANY_REQUESTS,
      code: ASSISTANT_BUDGET_EXCEEDED,
      message: `The assistant's limit for this ${period} is used up. Try again in ${retryAfter} seconds.`,
      limit,
      retry_after: retryAfter,
    },
    retryAfter,
  );
}

function unavailable(): AssistantBudgetRefusal {
  return new AssistantBudgetRefusal(
    HttpStatus.SERVICE_UNAVAILABLE,
    {
      statusCode: HttpStatus.SERVICE_UNAVAILABLE,
      code: ASSISTANT_BUDGET_UNAVAILABLE,
      message: 'The assistant is not available right now. Try again later.',
      retry_after: UNAVAILABLE_RETRY_S,
    },
    UNAVAILABLE_RETRY_S,
  );
}

interface Window {
  /** The window's number since the epoch: part of the key. */
  index: number;
  /** Whole seconds until the next window begins, at least 1. */
  left: number;
}

function windowOf(nowMs: number, seconds: number): Window {
  const length = seconds * 1000;
  const index = Math.floor(nowMs / length);
  return { index, left: Math.max(1, Math.ceil(((index + 1) * length - nowMs) / 1000)) };
}

/** An address as a key: not the address itself, which is personal data. */
function addressKey(address: string | undefined): string {
  const value = (address ?? '').trim().toLowerCase();
  if (!value) return 'unknown';
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

type Subject = Pick<RequestUser, 'userId' | 'demo' | 'orgId' | 'isService'>;

@Injectable()
export class AssistantBudgetService {
  private readonly logger = new Logger(AssistantBudgetService.name);

  constructor(
    private readonly store: AccessStore,
    private readonly settings: AssistantBudgetSettingsService,
  ) {}

  private keys(user: Subject, now: number) {
    const scope = isDemoSession(user) ? 'demo' : 'user';
    const hour = windowOf(now, HOUR_S);
    const day = windowOf(now, DAY_S);
    return {
      hour,
      day,
      hourKey: `assistant:budget:${scope}:${user.userId}:h${hour.index}`,
      dayKey: `assistant:budget:${scope}:${user.userId}:d${day.index}`,
    };
  }

  /**
   * Counts one chat request against the caller's budget, or refuses it.
   * Throws AssistantBudgetRefusal: 429 when a limit is used up, 503 when a
   * demo session cannot be counted.
   */
  async admit(user: Subject, address: string | undefined, now = Date.now()): Promise<void> {
    const demo = isDemoSession(user);
    let refusal: AssistantBudgetRefusal | null;
    try {
      refusal = await this.count(user, demo, address, now);
    } catch (error: any) {
      if (demo) {
        this.logger.warn(
          `assistant budget store unavailable, demo session refused: ${error?.name ?? 'Error'}`,
        );
        throw unavailable();
      }
      this.logger.warn(
        `assistant budget store unavailable, request not counted: ${error?.name ?? 'Error'}`,
      );
      return;
    }
    if (refusal) throw refusal;
  }

  /**
   * The order matters: a request refused by one counter does not use up the
   * ones after it. The address comes first, so a visitor at their own limit
   * takes nothing more from the persona everyone shares.
   */
  private async count(
    user: Subject,
    demo: boolean,
    address: string | undefined,
    now: number,
  ): Promise<AssistantBudgetRefusal | null> {
    const all = this.settings.limits();
    const limits = demo
      ? {
          perHour: all.demoRequestsPerHour,
          perDay: all.demoRequestsPerDay,
          tokens: all.demoTokensPerDay,
        }
      : { perHour: all.requestsPerHour, perDay: all.requestsPerDay, tokens: all.tokensPerDay };
    const { hour, day, hourKey, dayKey } = this.keys(user, now);

    if (demo) {
      const key = `assistant:budget:addr:${addressKey(address)}:h${hour.index}`;
      const made = await this.store.incrementBy(key, 'requests', 1, HOUR_S * 2);
      if (made > all.demoAddressRequestsPerHour) {
        return exceeded('address_requests_per_hour', hour.left);
      }
    }

    const used = (await this.store.readHash(dayKey)).tokens ?? 0;
    if (used >= limits.tokens) return exceeded('tokens_per_day', day.left);

    const inHour = await this.store.incrementBy(hourKey, 'requests', 1, HOUR_S * 2);
    if (inHour > limits.perHour) return exceeded('requests_per_hour', hour.left);

    const inDay = await this.store.incrementBy(dayKey, 'requests', 1, DAY_S * 2);
    if (inDay > limits.perDay) return exceeded('requests_per_day', day.left);

    return null;
  }

  /** Adds the tokens a turn used to the caller's day. Never throws. */
  async spend(user: Subject, tokens: number, now = Date.now()): Promise<void> {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    try {
      const { dayKey } = this.keys(user, now);
      await this.store.incrementBy(dayKey, 'tokens', Math.ceil(tokens), DAY_S * 2);
    } catch (error: any) {
      this.logger.warn(`assistant budget: tokens not counted: ${error?.name ?? 'Error'}`);
    }
  }
}
