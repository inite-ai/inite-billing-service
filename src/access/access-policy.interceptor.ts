import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Observable } from 'rxjs';
import { declaredAccess, describePolicy, type DeclaredAccess } from '../common/access-policy';
import { AccessObservationsService } from './access-observations.service';
import { groupOf, routeKeyOf } from './access-routes';
import { AccessSettingsService } from './access-settings.service';
import { evaluate } from './evaluate';
import { audienceMap, principalLabel, principalOf, type AudienceMap } from './principal';

/** The `error` of a refusal in `enforce` mode. */
export const ACCESS_POLICY_DENIED = 'access_policy_denied';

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
 */
@Injectable()
export class AccessPolicyInterceptor implements NestInterceptor {
  private readonly routes = new WeakMap<object, RouteAccess | null>();
  private audiences: AudienceMap | null = null;

  constructor(
    private readonly settings: AccessSettingsService,
    private readonly observations: AccessObservationsService,
    private readonly config: ConfigService,
  ) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    if (context.getType() !== 'http') return next.handle();
    const route = this.routeOf(context);
    if (!route) return next.handle();

    const mode = await this.settings.modeFor(route.group);
    if (mode === 'off') return next.handle();

    const request = context.switchToHttp().getRequest();
    this.audiences ??= audienceMap(this.config);
    const principal = principalOf(request, this.audiences);
    const verdict = evaluate(route.policy, principal, String(request?.method ?? ''));
    if (verdict.allowed) return next.handle();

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
    if (mode !== 'enforce') return next.handle();
    throw new ForbiddenException({
      statusCode: 403,
      error: ACCESS_POLICY_DENIED,
      message: 'This credential is not accepted on this route',
      reason: verdict.reason,
    });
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
