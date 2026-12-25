import {
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, tap } from 'rxjs';
import { routeKeyOf } from '../access/access-routes';
import { declaredAccess } from '../common/access-policy';
import { emitSecurityEvent } from './emit';

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ADMIN_PREFIX = '/v1/admin/';

interface AdminRoute {
  key: string;
  targetType: string | null;
}

/**
 * Records every request other than a read on an operator route as
 * `admin.action`: who (the operator's subject, from the verified token),
 * which route (its pattern), which target (the route's `:id`) and how it
 * ended.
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

    const { key, targetType } = route;
    const params: Record<string, unknown> = request.params ?? {};
    const id = params.id ?? Object.values(params)[0];
    const record = (failure?: unknown) => {
      const status = failure instanceof HttpException ? failure.getStatus() : 500;
      // A refusal is the filter's row (`access.refused`), not an action.
      if (failure !== undefined && (status === 401 || status === 403)) return;
      emitSecurityEvent({
        event: 'admin.action',
        route: key,
        request,
        targetType,
        targetId: typeof id === 'string' ? id : null,
        ...(failure !== undefined ? { failed: true, reason: `http_${status}` } : {}),
      });
    };
    return next.handle().pipe(tap({ complete: () => record(), error: (error) => record(error) }));
  }
}
