import { isDemoSession } from '../auth/demo-session';
import { isPlatformOperator } from '../auth/platform-operator';
import { requestContext, type RequestLike } from '../common/request-context';
import {
  metaOf,
  type SecurityEvent,
  type SecurityEventActor,
  type SecurityEventRecord,
} from './catalogue';
import { normalizeIp, scrubColumn, scrubDetails, subnetOf, userAgentHash } from './scrub';

/** The fields an entry of the catalogue carries beside the common ones. */
interface Specific {
  reason?: string | null;
  status?: number;
  door?: string;
  keyRef?: string;
  failed?: boolean;
  targetType?: string | null;
  targetId?: string | null;
  key?: string;
  old?: unknown;
  new?: unknown;
  rail?: string;
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

/**
 * Who a request comes from, from what its guards left on `request.user`: the
 * verified claims, never a token, a key or an address.
 */
export function actorOf(
  user: Record<string, any> | null | undefined,
): SecurityEventActor & { audience?: string | null } {
  if (!user) return { kind: 'anonymous' };
  if (user.isService) {
    const clientId = text(user.clientId);
    return { kind: clientId ? 'machine' : 'api_key', clientId: clientId ?? text(user.serviceCode) };
  }
  const userId = text(user.userId);
  const audience = Array.isArray(user.audience)
    ? user.audience.filter((a) => typeof a === 'string').join(' ') || null
    : null;
  if (text(user.actor)) {
    return {
      kind: 'agent',
      agentId: text(user.actor),
      clientId: text(user.actorClientId),
      onBehalfOfUserId: userId,
      audience,
    };
  }
  if (isDemoSession(user)) return { kind: 'demo', userId, audience };
  if (isPlatformOperator(user)) return { kind: 'operator', userId, audience };
  if (userId?.startsWith('did:web:')) return { kind: 'agent', agentId: userId, audience };
  if (userId?.startsWith('did:')) return { kind: 'person', userId, audience };
  return { kind: 'machine', userId, audience };
}

/** `METHOD /pattern/:id` of the matched route. Null before a route matched: a raw path can carry an id. */
export function routeOf(request: RequestLike | undefined): string | null {
  const pattern = request?.route?.path;
  if (typeof pattern !== 'string' || !pattern) return null;
  const method = typeof request?.method === 'string' ? request.method.toUpperCase() : '';
  return `${method} ${pattern}`.trim();
}

/** A reason is a code. Anything else would be free text in a column operators filter on. */
export function reasonCode(reason: unknown): string | null {
  if (typeof reason !== 'string' || !reason) return null;
  return /^[a-z0-9_.:-]{1,48}$/.test(reason) ? reason : 'other';
}

const defined = (fields: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));

/**
 * An event as it is stored and logged. The actor, the route's pattern, the
 * address, the user agent and the request id are those of the request in
 * flight (request-context.ts): the address is the one resolved from the
 * trusted hops (common/client-ip.ts), never a header read here.
 */
export function toSecurityEventRecord(event: SecurityEvent): SecurityEventRecord {
  const meta = metaOf(event.event);
  const own = event as Specific;
  const ctx = requestContext.get();
  const request = event.request ?? ctx?.request;
  const seen = actorOf(request?.user);
  const actor = event.actor ?? seen;
  const ip = normalizeIp(ctx?.ip);
  return {
    event: event.event,
    outcome: own.failed ? 'failure' : meta.outcome,
    reason: reasonCode(own.reason),
    actorKind: actor.kind,
    actorUserId: scrubColumn(actor.userId),
    actorClientId: scrubColumn(actor.clientId),
    actorAgentId: scrubColumn(actor.agentId),
    onBehalfOfUserId: scrubColumn(actor.onBehalfOfUserId),
    targetType: scrubColumn(
      own.targetType ??
        (event.event === 'setting.changed'
          ? 'setting'
          : event.event.startsWith('service_key.') && own.targetId
            ? 'service'
            : null),
    ),
    targetId: scrubColumn(own.targetId ?? own.key),
    clientId: scrubColumn(event.clientId ?? actor.clientId),
    audience: scrubColumn(event.audience ?? seen.audience),
    route: scrubColumn(event.route ?? routeOf(request)),
    ip,
    ipNet: subnetOf(ip),
    uaHash: userAgentHash(ctx?.userAgent),
    requestId: scrubColumn(ctx?.requestId),
    details: scrubDetails({
      ...event.details,
      // A field of the catalogue entry wins over a detail of the same name.
      ...defined({
        status: own.status,
        door: own.door,
        keyRef: own.keyRef,
        rail: own.rail,
        ...(event.event === 'setting.changed' ? { old: own.old, new: own.new } : {}),
      }),
    }),
  };
}
