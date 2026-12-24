import { SetMetadata } from '@nestjs/common';

/**
 * A route's declared access policy: who may call it, in one place, in one
 * vocabulary.
 *
 * `@Access(...)` only records the policy as metadata. It admits and refuses
 * nobody: the guards on the route do that, exactly as before. What the
 * declaration buys is that every route can be listed with the callers it is
 * meant for (`test/access-policy.spec.ts` does that and fails for a route
 * that has neither a declaration nor an entry in the baseline of routes that
 * predate this file), and that a declaration can be compared with the guards
 * beside it.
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

/** What stands in for a credential on a route that takes none. */
export type PublicProof =
  /** Nothing: the answer is the same for everyone. */
  | 'none'
  /** A payment provider's signature over the body, checked by the handler. */
  | 'provider-signature'
  /** An unguessable link token that names one order. */
  | 'link'
  /** A payment carried by the request itself (x402). */
  | 'payment';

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
  | { door: 'session'; contact?: ProvenContact }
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
export const Session = (options: { contact?: ProvenContact } = {}): AccessDoor => ({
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

/** Declares who a route, or every route of a controller, is for. */
export const Access = (...doors: AccessDoor[]) => {
  if (doors.length === 0) {
    throw new Error('@Access() needs at least one door: an empty policy admits nobody');
  }
  return SetMetadata(ACCESS_POLICY_KEY, doors);
};

/** Whether the policy lets an agent in, for a person or on its own. */
export function isAgentCallable(policy: AccessPolicy): boolean {
  return policy.some(
    (d) => d.door === 'token' && d.subject.some((s) => s === 'agent-for-person' || s === 'agent'),
  );
}
