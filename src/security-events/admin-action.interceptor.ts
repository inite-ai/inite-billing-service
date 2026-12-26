import {
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { Observable, tap } from 'rxjs';
import { routeKeyOf } from '../access/access-routes';
import { declaredAccess } from '../common/access-policy';
import type { SecurityEventDetails } from './catalogue';
import { emitSecurityEvent } from './emit';

export const ADMIN_ACTION_SUBJECT_KEY = 'adminActionSubject';

/** What an operator action was about, where the route's `:id` does not say. */
export interface AdminActionSubjectOf {
  /** `user`, `payout`, ...: what `targetId` is the id of. */
  targetType?: string;
  targetId?: string | null;
  /** Amounts, counts and ids. Never free text a person typed, never a secret. */
  details?: SecurityEventDetails;
}

type SubjectOf = (request: { body?: any; params?: any; query?: any }) => AdminActionSubjectOf;

/**
 * Names, from the request, what an operator action is about: the customer
 * whose credits are adjusted, the payouts of a bulk run. Without it the
 * `admin.action` row of a route with no `:id` says who acted and on which
 * route, but not on what.
 *
 * The function reads the request as it arrived, before validation: it must
 * not assume a field's type. A function that throws leaves the row as it
 * would be without it.
 */
export const AdminActionSubject = (of: SubjectOf) => SetMetadata(ADMIN_ACTION_SUBJECT_KEY, of);

/** A request value as a row may carry it: a short string or a finite number, else nothing. */
export const plainValue = (value: unknown): string | number | null =>
  typeof value === 'string'
    ? value.slice(0, 200)
    : typeof value === 'number' && Number.isFinite(value)
      ? value
      : null;

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ADMIN_PREFIX = '/v1/admin/';

interface AdminRoute {
  key: string;
  targetType: string | null;
  subjectOf: SubjectOf | null;
}

/**
 * Records every request other than a read on an operator route as
 * `admin.action`: who (the operator's subject, from the verified token),
 * which route (its pattern), which target (the route's `:id`, or what the
 * handler's `@AdminActionSubject` names) and how it ended.
 *
 * An operator route is one whose declared policy has the operator door
 * (`@Access(Operator())`), or any route under `/v1/admin/`: a new admin
 * controller is covered the day it is written.
 *
 * It runs after the guards, so it sees only requests they admitted; a
 * request they refused is an `access.refused` row, written by the exception
 * filter. The row is written when the handler has answered, without the
 * response waiting for it.
 */
@Injectable()
export class AdminActionInterceptor implements NestInterceptor {
  private readonly routes = new WeakMap<object, AdminRoute | null>();

  private routeOf(context: ExecutionContext): AdminRoute | null {
    const handler = context.getHandler();
    const known = this.routes.get(handler);
    if (known !== undefined) return known;
    const controller = context.getClass();
    const route = routeKeyOf(controller, handler);
    const operatorDoor = declaredAccess(handler, controller)?.policy.some(
      (door) => door.door === 'operator',
    );
    const admin = route && (operatorDoor || `${route.path}/`.startsWith(ADMIN_PREFIX));
    const found: AdminRoute | null = admin
      ? {
          key: route.key,
          // `/v1/admin/services/:id/regenerate-key` is about `services`.
          targetType:
            route.path
              .split('/')
              .filter(Boolean)
              .find((part, i) => i >= 2 && !part.startsWith(':')) ?? null,
          subjectOf: Reflect.getMetadata(ADMIN_ACTION_SUBJECT_KEY, handler) ?? null,
        }
      : null;
    this.routes.set(handler, found);
    return found;
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const request = context.switchToHttp().getRequest();
    const method = typeof request?.method === 'string' ? request.method.toUpperCase() : '';
    if (READS.has(method)) return next.handle();
    let route: AdminRoute | null = null;
    try {
      route = this.routeOf(context);
    } catch {
      route = null;
    }
    if (!route) return next.handle();

    const { key, targetType, subjectOf } = route;
    const params: Record<string, unknown> = request.params ?? {};
    const id = params.id ?? Object.values(params)[0];
    // Read before the handler runs: what was asked for, not what a handler left.
    let subject: AdminActionSubjectOf = {};
    try {
      subject = subjectOf?.(request) ?? {};
    } catch {
      subject = {};
    }
    const targetId = typeof subject.targetId === 'string' ? subject.targetId : id;
    const record = (failure?: unknown) => {
      const status = failure instanceof HttpException ? failure.getStatus() : 500;
      // A refusal is the filter's row (`access.refused`), not an action.
      if (failure !== undefined && (status === 401 || status === 403)) return;
      emitSecurityEvent({
        event: 'admin.action',
        route: key,
        request,
        targetType: typeof subject.targetType === 'string' ? subject.targetType : targetType,
        targetId: typeof targetId === 'string' ? targetId : null,
        ...(subject.details ? { details: subject.details } : {}),
        ...(failure !== undefined ? { failed: true, reason: `http_${status}` } : {}),
      });
    };
    return next.handle().pipe(tap({ complete: () => record(), error: (error) => record(error) }));
  }
}
