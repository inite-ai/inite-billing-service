import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  NestInterceptor,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Observable } from 'rxjs';
import {
  ACCESS_POLICY_DENIED,
  declaredAccess,
  describePolicy,
  type DeclaredAccess,
} from '../common/access-policy';
import { AccessObservationsService } from './access-observations.service';
import { groupOf, routeKeyOf } from './access-routes';
import {
  AccessSettingsService,
  DEFAULT_ACCESS_POLICY_MODE,
  type AccessPolicyMode,
} from './access-settings.service';
import { evaluate, type Verdict } from './evaluate';
import {
  audienceMap,
  principalLabel,
  principalOf,
  type AudienceMap,
  type Principal,
} from './principal';

/** The `error` of a refusal in `enforce` mode. */
export { ACCESS_POLICY_DENIED };
/** The `error` of the 503 when, in `enforce` mode, the comparison itself failed. */
export const ACCESS_POLICY_UNAVAILABLE = 'access_policy_unavailable';

/** One `access.policy_error` line per route and error class per minute. */
const ERROR_LOG_EVERY_MS = 60_000;
const MAX_ERROR_KEYS = 1_000;

interface RouteAccess extends DeclaredAccess {
  key: string;
  group: string;
  described: string;
}

/**
 * Compares every request that passed its route's guards with the route's
 * declared access policy (`@Access(...)`).
 *
 * It runs after the guards, so it can only see a request they admitted, and
 * it asks one question: would the declared policy have admitted this caller?
 * When the answer is no:
 *
 *  - `observe` (the default): the request continues exactly as it would have
 *    without this class, and an `access.would_deny` record is written;
 *  - `enforce`: the request is refused, 403 `access_policy_denied`;
 *  - `off`: nothing is looked at.
 *
 * A route with no declared policy is left alone in every mode.
 *
 * A failure inside this class is never the caller's problem in `observe`:
 * whatever throws here (reading the mode, naming the caller, evaluating,
 * recording), the request continues as if the class were absent, and an
 * `access.policy_error` line is written, at most one a minute per route and
 * error class. In `enforce` a failure to evaluate fails closed, 503
 * `access_policy_unavailable`, except on a route with a public door, which
 * asks for no credential and continues.
 */
@Injectable()
export class AccessPolicyInterceptor implements NestInterceptor {
  private readonly logger = new Logger('AccessPolicy');
  private readonly routes = new WeakMap<object, RouteAccess | null>();
  private readonly errorsLogged = new Map<string, number>();
  private audiences: AudienceMap | null = null;

  constructor(
    private readonly settings: AccessSettingsService,
    private readonly observations: AccessObservationsService,
    private readonly config: ConfigService,
  ) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    let route: RouteAccess | null;
    try {
      if (context.getType() !== 'http') return next.handle();
      route = this.routeOf(context);
    } catch (error) {
      // A declaration that cannot be read is treated as none.
      this.fault('unknown', 'route', error);
      return next.handle();
    }
    if (!route) return next.handle();

    let mode: AccessPolicyMode;
    try {
      mode = await this.settings.modeFor(route.group);
    } catch (error) {
      // A mode that cannot be told is the default one.
      this.fault(route.key, 'mode', error);
      mode = DEFAULT_ACCESS_POLICY_MODE;
    }
    if (mode === 'off') return next.handle();

    let principal: Principal;
    let verdict: Verdict;
    try {
      const request = context.switchToHttp().getRequest();
      this.audiences ??= audienceMap(this.config);
      principal = principalOf(request, this.audiences);
      verdict = evaluate(route.policy, principal, String(request?.method ?? ''));
    } catch (error) {
      this.fault(route.key, 'evaluate', error);
      const open = route.policy.some((door) => door.door === 'public');
      if (mode !== 'enforce' || open) return next.handle();
      throw new ServiceUnavailableException({
        statusCode: 503,
        error: ACCESS_POLICY_UNAVAILABLE,
        message: 'Access to this route could not be checked; try again',
      });
    }
    if (verdict.allowed) return next.handle();

    try {
      this.observations.record({
        route: route.key,
        group: route.group,
        mode,
        policy: route.described,
        enforced: route.enforced,
        principal: principalLabel(principal),
        audience: principal.audience,
        clientId: principal.clientId,
        act: principal.act,
        emailVerified: principal.emailVerified,
        reason: verdict.reason,
      });
    } catch (error) {
      // The verdict stands whether or not it could be written down.
      this.fault(route.key, 'record', error);
    }
    if (mode !== 'enforce') return next.handle();
    throw new ForbiddenException({
      statusCode: 403,
      error: ACCESS_POLICY_DENIED,
      message: 'This credential is not accepted on this route',
      reason: verdict.reason,
    });
  }

  /**
   * Writes down that this class failed: where, and the class of the error.
   * Never the error's message, which may quote what it choked on. Never throws.
   */
  private fault(route: string, step: string, error: unknown): void {
    try {
      const errorClass =
        error instanceof Error ? error.constructor?.name || error.name || 'Error' : typeof error;
      const key = `${route}|${step}|${errorClass}`;
      const now = Date.now();
      const last = this.errorsLogged.get(key);
      if (last !== undefined && now - last < ERROR_LOG_EVERY_MS) return;
      if (last === undefined && this.errorsLogged.size >= MAX_ERROR_KEYS) this.errorsLogged.clear();
      this.errorsLogged.set(key, now);
      this.logger.error(
        JSON.stringify({ event: 'access.policy_error', route, step, error_class: errorClass }),
      );
    } catch {
      // Nothing left to tell anyone with.
    }
  }

  private routeOf(context: ExecutionContext): RouteAccess | null {
    const handler = context.getHandler();
    const known = this.routes.get(handler);
    if (known !== undefined) return known;
    const declared = declaredAccess(handler, context.getClass());
    const named = declared && routeKeyOf(context.getClass(), handler);
    const route =
      declared && named
        ? {
            ...declared,
            key: named.key,
            group: groupOf(named.path),
            described: describePolicy(declared.policy),
          }
        : null;
    this.routes.set(handler, route);
    return route;
  }
}
