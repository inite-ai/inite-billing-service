import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';

/** The first path of a `@Controller()` or a route decorator. */
function firstPath(target: object): string {
  const path: unknown = Reflect.getMetadata(PATH_METADATA, target);
  return String((Array.isArray(path) ? path[0] : path) ?? '');
}

/**
 * A route as its decorators name it: `POST /v1/checkout/sessions/:id/pay`.
 * The same key `test/access-policy.spec.ts` lists routes under. Undefined for
 * a method that is not a route.
 */
export function routeKeyOf(
  controller: object,
  handler: object,
): { key: string; path: string } | undefined {
  const verb: RequestMethod | undefined = Reflect.getMetadata(METHOD_METADATA, handler);
  if (verb === undefined) return undefined;
  const parts = [firstPath(controller), firstPath(handler)]
    .flatMap((p) => p.split('/'))
    .filter(Boolean);
  const path = `/${parts.join('/')}`;
  return { key: `${RequestMethod[verb]} ${path}`, path };
}

/**
 * The group a route's mode can be set for: the first path segment after
 * `/v1` (`checkout`, `subscriptions`, `admin`, `wallet`, ...), or the first
 * segment of a path outside `/v1` (`mcp`, `health`, `webhooks`).
 */
export function groupOf(path: string): string {
  const segments = path.split('/').filter(Boolean);
  const first = segments[0] === 'v1' ? segments[1] : segments[0];
  return (first ?? 'root').replace(/^\.+/, '').toLowerCase() || 'root';
}
