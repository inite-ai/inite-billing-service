import type { RequestLike } from '../common/request-context';

/**
 * The catalogue of security events: every event billing records about who
 * was refused, which key was rejected, revealed or replaced, what an operator
 * did and which setting changed. It is a type, so a name that is not listed
 * here, or an event without the fields its entry requires, does not compile.
 *
 * Never in an event: a token, an API key, a secret, a signature, a cookie or
 * an e-mail address. A person is a user id; a presented key is a short keyed
 * hash (scrub.ts); a service is its id.
 *
 * The same vocabulary as INITE Auth's `security_events`, so one query reads
 * both services' streams.
 */
export type SecurityEventOutcome = 'success' | 'failure' | 'refused';

export type ActorKind =
  'person' | 'operator' | 'agent' | 'machine' | 'demo' | 'api_key' | 'system' | 'anonymous';

/** Who did it. An agent also says whose authority it used. */
export interface SecurityEventActor {
  kind: ActorKind;
  userId?: string | null;
  clientId?: string | null;
  agentId?: string | null;
  onBehalfOfUserId?: string | null;
}

export type DetailValue =
  string | number | boolean | null | string[] | Record<string, string | number | boolean | null>;
export type SecurityEventDetails = Record<string, DetailValue | undefined>;

/**
 * What every event may carry. The actor, the route's pattern, the address,
 * the user agent and the request id are those of the request in flight
 * (common/request-context.ts) unless given here.
 */
interface Common {
  actor?: SecurityEventActor;
  /** The OAuth client or product involved. */
  clientId?: string | null;
  audience?: string | null;
  /** `METHOD /pattern/:id`, never a path with an id in it. */
  route?: string | null;
  /** The request, where the caller holds it and no context is open. Not stored. */
  request?: RequestLike;
  details?: SecurityEventDetails;
}

/** Which of the three service-key lookups met the key. */
export type ServiceKeyDoor = 'service' | 'jwt-or-service' | 'optional-service';

/** The value of a runtime setting as an event carries it. */
export type SettingValue = string | number | boolean | null | Record<string, string | number>;

export type SecurityEvent =
  /** A request answered 401 or 403: by a guard, the declared policy or a handler. */
  | (Common & {
      event: 'access.refused';
      /** A code: `audience_not_first_party`, `demo_read_only`, `access_policy_denied`, ... */
      reason: string;
      status: 401 | 403;
    })
  /** An `x-api-key` that names no service, or a service that is switched off. */
  | (Common & {
      event: 'service_key.rejected';
      reason: 'unknown_key' | 'inactive_service';
      door: ServiceKeyDoor;
      /** A short keyed hash of the presented key (scrub.ts), never the key. */
      keyRef: string;
      /** The service, when the key is a real one of a service switched off. */
      targetId?: string | null;
    })
  /** A request other than a read on an operator route that reached its handler. */
  | (Common & {
      event: 'admin.action';
      /** The handler threw: the action did not happen as asked. */
      failed?: boolean;
      /** For a failure: `http_404`, `http_409`, ... */
      reason?: string | null;
      targetType?: string | null;
      targetId?: string | null;
    })
  /** An operator read a service's full API key. */
  | (Common & { event: 'service_key.revealed'; targetId: string })
  /** An operator replaced a service's API key. */
  | (Common & { event: 'service_key.rotated'; targetId: string })
  /**
   * An operator moved money or credits by hand. Each is written in the same
   * transaction as the change it tells of: neither happens without the other.
   */
  | (Common & { event: 'order.refunded_by_operator'; targetId: string })
  | (Common & { event: 'credits.adjusted_by_operator'; targetId: string })
  | (Common & { event: 'payout.processed_by_operator'; targetId: string })
  | (Common & { event: 'payout.failed_by_operator'; targetId: string })
  /** A runtime setting was written. */
  | (Common & { event: 'setting.changed'; key: string; old: SettingValue; new: SettingValue })
  /** A provider webhook whose signature or secret did not verify. */
  | (Common & { event: 'webhook.signature_failed'; rail: string });

export type SecurityEventName = SecurityEvent['event'];

/**
 * How an event is written and how long it is kept.
 *
 *  - `change`: something was changed or disclosed. Kept for the longer
 *    retention. An entry with `transactional` is written through
 *    `SecurityEventsService.withChange`: the row is inserted in the same
 *    database transaction as the change, and a row that cannot be written
 *    fails the change.
 *  - `volume`: refusals and rejections. Best effort: the line is written, the
 *    insert is not waited for, and a failed insert is logged, never thrown.
 */
export type SecurityEventClass = 'change' | 'volume';

interface Meta {
  class: SecurityEventClass;
  outcome: SecurityEventOutcome;
  transactional?: true;
  /** It says the request was refused: no second refusal row for the same request. */
  refusal?: true;
  /** At most this many rows a minute for one event, route and network. */
  sampled?: number;
}

export const SECURITY_EVENTS = {
  'access.refused': { class: 'volume', outcome: 'refused', refusal: true, sampled: 10 },
  'service_key.rejected': { class: 'volume', outcome: 'refused', refusal: true, sampled: 10 },
  'webhook.signature_failed': { class: 'volume', outcome: 'refused', refusal: true, sampled: 10 },
  'admin.action': { class: 'change', outcome: 'success' },
  'service_key.revealed': { class: 'change', outcome: 'success', transactional: true },
  'service_key.rotated': { class: 'change', outcome: 'success', transactional: true },
  'setting.changed': { class: 'change', outcome: 'success', transactional: true },
  'order.refunded_by_operator': { class: 'change', outcome: 'success', transactional: true },
  'credits.adjusted_by_operator': { class: 'change', outcome: 'success', transactional: true },
  'payout.processed_by_operator': { class: 'change', outcome: 'success', transactional: true },
  'payout.failed_by_operator': { class: 'change', outcome: 'success', transactional: true },
} as const satisfies Record<SecurityEventName, Meta>;

export const SECURITY_EVENT_NAMES = Object.keys(SECURITY_EVENTS) as SecurityEventName[];
export const SECURITY_EVENT_OUTCOMES: readonly SecurityEventOutcome[] = [
  'success',
  'failure',
  'refused',
];

export const metaOf = (name: SecurityEventName): Meta => SECURITY_EVENTS[name];

/** The events of the `volume` class: the retention job removes them sooner. */
export const VOLUME_EVENT_NAMES: string[] = SECURITY_EVENT_NAMES.filter(
  (name) => metaOf(name).class === 'volume',
);

type TransactionalName = {
  [K in SecurityEventName]: (typeof SECURITY_EVENTS)[K] extends { transactional: true } ? K : never;
}[SecurityEventName];

/** The events that are written with the change they describe, or not at all. */
export type ChangeEvent = Extract<SecurityEvent, { event: TransactionalName }>;

/** An event as it is stored and logged: one row of `security_events`. */
export interface SecurityEventRecord {
  event: SecurityEventName;
  outcome: SecurityEventOutcome;
  reason: string | null;
  actorKind: ActorKind;
  actorUserId: string | null;
  actorClientId: string | null;
  actorAgentId: string | null;
  onBehalfOfUserId: string | null;
  targetType: string | null;
  targetId: string | null;
  clientId: string | null;
  audience: string | null;
  route: string | null;
  ip: string | null;
  ipNet: string | null;
  uaHash: string | null;
  requestId: string | null;
  details: Record<string, unknown> | null;
}
