import type { AccessDoor, AccessPolicy, TokenSubject } from '../common/access-policy';
import type { Principal, PrincipalKind } from './principal';

/**
 * Whether a route's declared policy admits a principal. A policy is a list of
 * doors and the caller needs one. Pure: no request, no configuration.
 */
export type DenyReason =
  | 'no_credential'
  | 'link_required'
  | 'service_credential_required'
  | 'service_credential_not_accepted'
  | 'service_token_required'
  | 'service_key_required'
  | 'scope_missing'
  | 'acts_for_person'
  | 'subject_not_person'
  | 'subject_not_admitted'
  | 'audience_not_first_party'
  | 'audience_mismatch'
  | 'email_not_verified'
  | 'demo_session'
  | 'not_operator';

export type Verdict = { allowed: true } | { allowed: false; reason: DenyReason };

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

const SUBJECT: Partial<Record<PrincipalKind, TokenSubject>> = {
  person: 'person',
  'agent-for-person': 'agent-for-person',
  agent: 'agent',
};

const isService = (p: Principal) => p.kind === 'service-key' || p.kind === 'service-token';
const hasNoCredential = (p: Principal) => p.kind === 'anonymous' || p.kind === 'link';

/** Why a first-party session door stays shut, or null. */
function sessionRefusal(
  principal: Principal,
  method: string,
  door: { contact?: string; demo?: string },
): DenyReason | null {
  if (hasNoCredential(principal)) return 'no_credential';
  if (isService(principal)) return 'service_credential_not_accepted';
  if (principal.act) return 'acts_for_person';
  if (principal.kind !== 'person') return 'subject_not_person';
  if (principal.audience !== 'first-party') return 'audience_not_first_party';
  if (principal.demo && !(door.demo === 'read' && READS.has(method.toUpperCase()))) {
    return 'demo_session';
  }
  if (door.contact === 'verified-email' && !principal.emailVerified) return 'email_not_verified';
  return null;
}

function doorRefusal(door: AccessDoor, principal: Principal, method: string): DenyReason | null {
  switch (door.door) {
    case 'public':
      // A link stands in for a credential; it does not widen one. A caller the
      // guards authenticated came in by its credential and needs a door for it.
      return door.proof === 'link' && !hasNoCredential(principal) ? 'link_required' : null;
    case 'session':
      return sessionRefusal(principal, method, door);
    case 'operator': {
      // An operator is recognised on a first-party session only.
      const session = sessionRefusal(principal, method, {});
      if (session) return session;
      return principal.operator ? null : 'not_operator';
    }
    case 'token': {
      if (hasNoCredential(principal)) return 'no_credential';
      if (isService(principal)) return 'service_credential_not_accepted';
      const subject = SUBJECT[principal.kind];
      if (!subject || !door.subject.includes(subject)) {
        return principal.act ? 'acts_for_person' : 'subject_not_admitted';
      }
      if (principal.audience !== door.audience) return 'audience_mismatch';
      if (door.scope && !principal.scopes.includes(door.scope)) return 'scope_missing';
      if (principal.demo) return 'demo_session';
      if (door.contact === 'verified-email' && !principal.emailVerified) {
        return 'email_not_verified';
      }
      return null;
    }
    case 'machine': {
      if (hasNoCredential(principal)) return 'no_credential';
      if (!isService(principal)) return 'service_credential_required';
      if (door.credential === 'key') {
        return principal.kind === 'service-key' ? null : 'service_key_required';
      }
      if (principal.kind !== 'service-token') return 'service_token_required';
      return principal.scopes.includes(door.scope) ? null : 'scope_missing';
    }
  }
}

/** A door of the same family as the credential explains a refusal best. */
function sameFamily(door: AccessDoor, principal: Principal): boolean {
  if (door.door === 'public') return false;
  return (door.door === 'machine') === isService(principal);
}

/**
 * Among the doors that could have taken this kind of credential, the reason
 * of the one that came closest: a token door when the token names one of
 * billing's own resources, otherwise the first.
 */
export function evaluate(policy: AccessPolicy, principal: Principal, method: string): Verdict {
  const refusals: Array<{ door: AccessDoor; reason: DenyReason }> = [];
  for (const door of policy) {
    const reason = doorRefusal(door, principal, method);
    if (!reason) return { allowed: true };
    refusals.push({ door, reason });
  }
  const family = refusals.filter((r) => sameFamily(r.door, principal));
  const exact = family.find(
    (r) =>
      (r.door.door === 'token' && r.door.audience === principal.audience) ||
      (r.door.door === 'machine' &&
        (r.door.credential === 'key') === (principal.kind === 'service-key')),
  );
  const chosen = exact ?? family[0] ?? refusals[0];
  // An empty policy cannot be declared (`Access()` throws); refuse if one appears.
  return { allowed: false, reason: chosen?.reason ?? 'no_credential' };
}
