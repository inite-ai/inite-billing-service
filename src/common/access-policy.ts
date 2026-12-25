import { SetMetadata, applyDecorators } from '@nestjs/common';

/**
 * A route's declared access policy: who may call it, in one place, in one
 * vocabulary.
 *
 * `@Access(...)` only records the policy as metadata. The guards on the route
 * still decide who gets in, exactly as before. What the declaration buys is
 * that every route can be listed with the callers it is meant for
 * (`test/access-policy.spec.ts` does that and fails for a route that has
 * neither a declaration nor an entry in the baseline of routes that predate
 * this file), that a declaration can be compared with the guards beside it,
 * and that `AccessPolicyInterceptor` (src/access) can compare each request
 * with it: by default it only records the requests the policy would refuse.
 *
 * A declaration the guards do not yet hold to is a target, and says so:
 *
 *   @Access(Session(), { enforced: false })
 *
 * The guards on such a route admit more callers than the policy names. The
 * test keeps the list of these routes and it only shrinks.
 *
 * A policy is a list of doors; a caller needs one of them.
 *
 *   @Access(Public())                                  anyone, no credential
 *   @Access(Session())                                 a person signed in to a first-party app
 *   @Access(Session({ contact: 'verified-email' }))    ...whose e-mail the identity provider confirmed
 *   @Access(Token({ audience: 'mcp', scope: 'billing:account', subject: ['agent-for-person'] }))
 *   @Access(Machine({ scope: 'billing:checkout' }))    a product's client_credentials token
 *   @Access(Machine({ credential: 'key' }))            a product's static x-api-key
 *   @Access(Operator())                                an operator of this installation
 *   @Access(Session(), Machine({ credential: 'key' })) either door
 */
export const ACCESS_POLICY_KEY = 'accessPolicy';
/** The `error` (and problem `code`) of a refusal of a credential a route is not for. */
export const ACCESS_POLICY_DENIED = 'access_policy_denied';
/** `true` beside a policy that is a target the route's guards do not hold to yet. */
export const ACCESS_POLICY_TARGET_KEY = 'accessPolicyTarget';

export interface AccessOptions {
  /**
   * `false` when the guards on the route admit callers the policy does not
   * name: the policy is where the route is going, not what it does today.
   */
  enforced?: boolean;
}

/** What stands in for a credential on a route that takes none. */
export type PublicProof =
  /** Nothing: the answer is the same for everyone. */
  | 'none'
  /**
   * What a payment provider sends to prove a notification is its own, checked
   * by the handler: a signature over the body or, on the rails that have
   * none, the secret the rail was configured with.
   */
  | 'provider-signature'
  /** An unguessable link token that names one order. */
  | 'link'
  /** A payment carried by the request itself (x402). */
  | 'payment';

/**
 * What a session of the shared public demo may do on a route. Absent: nothing.
 * `read`: the read methods (GET, HEAD, OPTIONS).
 */
export type DemoAccess = 'read';

/** A contact the identity provider has proven for the person. */
export type ProvenContact = 'verified-email';

/**
 * Billing's own OAuth resources (RFC 8707), by short name: the MCP endpoint,
 * a gateway slug under it, the wallet MCP and the agent wallet API. The URLs
 * are in `auth/token-contract.ts`.
 */
export type TokenAudience = 'mcp' | 'mcp-gateway' | 'wallet-mcp' | 'agent-wallet';

/** Whose token it is, on a door that takes a token issued for one of billing's resources. */
export type TokenSubject =
  /** The person, through a client of their own, nobody acting for them. */
  | 'person'
  /** An agent or third-party app the person connected (the token carries `act`). */
  | 'agent-for-person'
  /** An agent on its own INITE identity. */
  | 'agent';

export type AccessDoor =
  | { door: 'public'; proof: PublicProof }
  | { door: 'session'; contact?: ProvenContact; demo?: DemoAccess }
  | {
      door: 'token';
      audience: TokenAudience;
      scope?: string;
      subject: TokenSubject[];
      contact?: ProvenContact;
    }
  | { door: 'machine'; credential: 'token'; scope: string }
  | { door: 'machine'; credential: 'key' }
  | { door: 'operator' };

export type AccessPolicy = AccessDoor[];

/** Anyone. Say what, if anything, the request must carry in place of a credential. */
export const Public = (options: { proof?: PublicProof } = {}): AccessDoor => ({
  door: 'public',
  proof: options.proof ?? 'none',
});

/**
 * A person signed in to a first-party application: a token issued for one of
 * the configured first-party audiences, with nobody acting for them.
 */
export const Session = (
  options: { contact?: ProvenContact; demo?: DemoAccess } = {},
): AccessDoor => ({
  door: 'session',
  ...options,
});

/** A token issued for one of billing's own resources, to the subjects named. */
export const Token = (options: {
  audience: TokenAudience;
  scope?: string;
  subject: TokenSubject[];
  contact?: ProvenContact;
}): AccessDoor => ({ door: 'token', ...options });

/**
 * A product calling as itself: a `client_credentials` token with the scope
 * named, or (`credential: 'key'`) the product's static `x-api-key`.
 */
export function Machine(options: { scope: string }): AccessDoor;
export function Machine(options: { credential: 'key' }): AccessDoor;
export function Machine(options: { scope?: string; credential?: 'key' }): AccessDoor {
  return options.credential === 'key'
    ? { door: 'machine', credential: 'key' }
    : { door: 'machine', credential: 'token', scope: options.scope as string };
}

/** An operator of this installation (never the admin of an organisation). */
export const Operator = (): AccessDoor => ({ door: 'operator' });

const isDoor = (value: AccessDoor | AccessOptions): value is AccessDoor => 'door' in value;

/**
 * Declares who a route, or every route of a controller, is for. The last
 * argument may be options: `{ enforced: false }` for a target policy.
 */
export const Access = (...declaration: Array<AccessDoor | AccessOptions>) => {
  const doors = declaration.filter(isDoor);
  const options: AccessOptions = Object.assign({}, ...declaration.filter((d) => !isDoor(d)));
  if (doors.length === 0) {
    throw new Error('@Access() needs at least one door: an empty policy admits nobody');
  }
  return applyDecorators(
    SetMetadata(ACCESS_POLICY_KEY, doors),
    SetMetadata(ACCESS_POLICY_TARGET_KEY, options.enforced === false),
  );
};

export interface DeclaredAccess {
  policy: AccessPolicy;
  /** `false` for a target the route's guards do not hold to yet. */
  enforced: boolean;
}

/** The policy of a route: the handler's, or else its controller's. */
export function declaredAccess(handler: object, controller: object): DeclaredAccess | undefined {
  for (const target of [handler, controller]) {
    const policy: AccessPolicy | undefined = Reflect.getMetadata(ACCESS_POLICY_KEY, target);
    if (policy) {
      return { policy, enforced: Reflect.getMetadata(ACCESS_POLICY_TARGET_KEY, target) !== true };
    }
  }
  return undefined;
}

/** A policy on one line, for a log or a table: `session(verified-email) | machine(key)`. */
export function describePolicy(policy: AccessPolicy): string {
  return policy
    .map((d) => {
      switch (d.door) {
        case 'public':
          return d.proof === 'none' ? 'public' : `public(${d.proof})`;
        case 'session': {
          const fields = [d.contact, d.demo ? `demo-${d.demo}` : undefined].filter(Boolean);
          return fields.length ? `session(${fields.join(', ')})` : 'session';
        }
        case 'token':
          return `token(${[d.audience, d.scope, d.subject.join('/'), d.contact].filter(Boolean).join(', ')})`;
        case 'machine':
          return d.credential === 'key' ? 'machine(key)' : `machine(${d.scope})`;
        case 'operator':
          return 'operator';
      }
    })
    .join(' | ');
}

/** Whether the policy lets an agent in, for a person or on its own. */
export function isAgentCallable(policy: AccessPolicy): boolean {
  return policy.some(
    (d) => d.door === 'token' && d.subject.some((s) => s === 'agent-for-person' || s === 'agent'),
  );
}
