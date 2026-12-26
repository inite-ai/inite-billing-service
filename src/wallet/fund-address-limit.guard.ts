import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { AccessObservationsService } from '../access/access-observations.service';
import { groupOf, routeKeyOf } from '../access/access-routes';
import { AccessSettingsService } from '../access/access-settings.service';
import { AccessStore } from '../access/access-store';

/**
 * How many top-ups may be started for one wallet address.
 *
 * WHY. `/v1/public/fund/<address>` is public on purpose: it is the page a
 * person is handed to send money to a wallet. Starting a card or PIX top-up
 * opens an order with a payment provider, and the only limit on it was the
 * throttler's, per network address of the caller. Callers from many
 * addresses could open orders for one wallet without bound.
 *
 * Fixed windows in the shared store, keyed by a hash of the wallet address
 * (card and PIX together): FUND_STARTS_PER_HOUR in the clock hour and
 * FUND_STARTS_PER_DAY in the day (UTC). A start is counted when it is asked
 * for, whether or not the provider then opens an order.
 *
 * WHAT HAPPENS OVER THE LIMIT is the access-policy mode of the route's group
 * (`public`), the runtime setting an operator changes in the admin console:
 *  - `off`      nothing is counted;
 *  - `observe`  (the default) the request goes through and is recorded as an
 *               `access.would_deny` with the reason `fund_address_limit`,
 *               beside the other would-deny counters;
 *  - `enforce`  the request is refused, 429 `rate_limited` with the reason
 *               `fund_address_limit` and `Retry-After`.
 *
 * WHEN THE STORE DOES NOT ANSWER the request goes through with a warning in
 * the log: a person paying is not stopped because a counter cannot be read,
 * and the throttler's limit still holds.
 */
export const FUND_ADDRESS_LIMIT = 'fund_address_limit';
export const FUND_STARTS_PER_HOUR = 10;
export const FUND_STARTS_PER_DAY = 30;

const HOUR_S = 3600;
const DAY_S = 86_400;
const ADDRESS = /^0x[0-9a-f]{40}$/;
/** One warning a minute while the store is down. */
const WARN_EVERY_MS = 60_000;

interface Window {
  index: number;
  /** Whole seconds until the next window begins, at least 1. */
  left: number;
}

function windowOf(nowMs: number, seconds: number): Window {
  const length = seconds * 1000;
  const index = Math.floor(nowMs / length);
  return { index, left: Math.max(1, Math.ceil(((index + 1) * length - nowMs) / 1000)) };
}

/** The address as a counter's field: a hash, so the store holds no list of wallets. */
function addressField(address: string): string {
  return createHash('sha256').update(address).digest('hex').slice(0, 32);
}

export class FundAddressLimitRefusal extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        code: 'rate_limited',
        reason: FUND_ADDRESS_LIMIT,
        message: `Too many top-ups were started for this wallet. Try again in ${retryAfterSeconds} seconds.`,
        retry_after: retryAfterSeconds,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

@Injectable()
export class FundAddressLimitGuard implements CanActivate {
  private readonly logger = new Logger(FundAddressLimitGuard.name);
  private warnedAt = 0;

  constructor(
    private readonly store: AccessStore,
    private readonly settings: AccessSettingsService,
    private readonly observations: AccessObservationsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest();
    const raw = request?.params?.address;
    const address = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    // Not an address: the handler answers 404, and nothing is counted for it.
    if (!ADDRESS.test(address)) return true;

    const route = routeKeyOf(context.getClass(), context.getHandler());
    const group = route ? groupOf(route.path) : 'public';
    let mode: 'off' | 'observe' | 'enforce';
    try {
      mode = await this.settings.modeFor(group);
    } catch {
      mode = 'observe';
    }
    if (mode === 'off') return true;

    let retryAfter: number | null;
    try {
      retryAfter = await this.count(address, Date.now());
    } catch (error: any) {
      this.warn(error);
      return true;
    }
    if (retryAfter === null) return true;

    this.observations.record({
      route: route?.key ?? 'POST /v1/public/fund/:address',
      group,
      mode,
      policy: 'public',
      enforced: true,
      principal: 'anonymous',
      audience: 'none',
      clientId: null,
      act: false,
      emailVerified: false,
      reason: FUND_ADDRESS_LIMIT,
    });
    if (mode !== 'enforce') return true;
    http.getResponse()?.setHeader?.('Retry-After', String(retryAfter));
    throw new FundAddressLimitRefusal(retryAfter);
  }

  /** Counts one start; the seconds to wait when a window is over its limit, else null. */
  private async count(address: string, now: number): Promise<number | null> {
    const field = addressField(address);
    const hour = windowOf(now, HOUR_S);
    const day = windowOf(now, DAY_S);
    const [inHour, inDay] = await Promise.all([
      this.store.incrementBy(`fund:address:h${hour.index}`, field, 1, HOUR_S * 2),
      this.store.incrementBy(`fund:address:d${day.index}`, field, 1, DAY_S * 2),
    ]);
    if (inDay > FUND_STARTS_PER_DAY) return day.left;
    if (inHour > FUND_STARTS_PER_HOUR) return hour.left;
    return null;
  }

  private warn(error: { name?: string } | undefined): void {
    const now = Date.now();
    if (now - this.warnedAt < WARN_EVERY_MS) return;
    this.warnedAt = now;
    this.logger.warn(`fund address limit not counted: ${error?.name ?? 'Error'}`);
  }
}
