/**
 * Whose token it is, from its verified subject. INITE Auth writes a DID in
 * `sub` (Triad contract S-1): a person's `did:key:…`, an agent's own
 * `did:web:…`, and for any other `client_credentials` token the client's
 * company or client id, which is no DID.
 *
 * - `person`: a DID that is not a `did:web`.
 * - `agent`: a `did:web`, an agent on its own identity.
 * - `machine`: anything else, an OAuth client acting as itself.
 *
 * A token that carries `act` is held by an application or agent for the
 * person in `sub`; that is told by `act`, not here.
 */
export type TokenSubjectKind = 'person' | 'agent' | 'machine';

export function tokenSubjectKind(subject: unknown): TokenSubjectKind {
  const sub = typeof subject === 'string' ? subject : '';
  if (sub.startsWith('did:web:')) return 'agent';
  return sub.startsWith('did:') ? 'person' : 'machine';
}

/** Whether somebody acts for the subject: the token carries `act`. */
export function actsForSubject(user: { actor?: unknown } | null | undefined): boolean {
  return typeof user?.actor === 'string' && user.actor !== '';
}
