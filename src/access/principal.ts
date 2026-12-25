import { isDemoSession } from '../auth/demo-session';
import { isPlatformOperator } from '../auth/platform-operator';
import { audienceKind, type AudienceKind, type AudienceMap } from '../auth/token-audience';
import { WALLET_GRANT_TYPE, WALLET_SCOPE } from '../wallet/agent-limits';

/**
 * Who a request comes from, told once from what the route's guards left on
 * the request. The guards verify the credential; this only names its kind, so
 * a route's declared policy can be compared with it.
 *
 * Nothing here reads a token, an e-mail address or a key: only the verified
 * claims the guards already put on `request.user`.
 */
export type PrincipalKind =
  /** No credential at all. */
  | 'anonymous'
  /** No session, but a checkout link token that names one order. */
  | 'link'
  /** A person, nobody acting for them. */
  | 'person'
  /** An agent or an application the person connected: the token carries `act`. */
  | 'agent-for-person'
  /** An agent on its own identity: its did:web is the subject. */
  | 'agent'
  /** A token whose subject is no DID: an OAuth client acting as itself. */
  | 'machine'
  /** A product, by its static `x-api-key`. */
  | 'service-key'
  /** A product, by its `client_credentials` token for the service API. */
  | 'service-token';

// Told in src/auth, where the guards read it too; named here for the comparison.
export { audienceKind, audienceMap } from '../auth/token-audience';
export type { AudienceKind, AudienceMap } from '../auth/token-audience';

export interface Principal {
  kind: PrincipalKind;
  audience: AudienceKind;
  /**
   * The OAuth client the credential belongs to, where the request says: the
   * first-party client id (the audience itself), the acting client of an
   * `act` token, a service token's client id, or a service key's product code.
   */
  clientId: string | null;
  /** The token carries `act`. */
  act: boolean;
  operator: boolean;
  demo: boolean;
  emailVerified: boolean;
  scopes: string[];
}

interface RequestLike {
  user?: Record<string, any> | null;
  checkoutLinkToken?: unknown;
}

const CLIENT_ID = /^[\w.:@/-]{1,80}$/;
/** A client id as it may be written to a log and a counter: short and plain, or nothing. */
function plainClientId(value: unknown): string | null {
  return typeof value === 'string' && CLIENT_ID.test(value) ? value : null;
}

export function principalOf(request: RequestLike, map: AudienceMap): Principal {
  const user = request.user;
  const none = {
    audience: 'none' as const,
    clientId: null,
    act: false,
    operator: false,
    demo: false,
    emailVerified: false,
    scopes: [] as string[],
  };
  if (!user) return { ...none, kind: request.checkoutLinkToken ? 'link' : 'anonymous' };
  if (user.isService) {
    const byToken = typeof user.clientId === 'string' && user.clientId !== '';
    return {
      ...none,
      kind: byToken ? 'service-token' : 'service-key',
      clientId: plainClientId(byToken ? user.clientId : user.serviceCode),
      scopes: Array.isArray(user.scopes) ? user.scopes : [],
    };
  }

  const act = typeof user.actor === 'string' && user.actor !== '';
  const subject = typeof user.userId === 'string' ? user.userId : '';
  const kind: PrincipalKind = act
    ? 'agent-for-person'
    : subject.startsWith('did:web:')
      ? 'agent'
      : subject.startsWith('did:')
        ? 'person'
        : 'machine';
  const { kind: audience, firstPartyClient } = audienceKind(user.audience, map);
  return {
    kind,
    audience,
    clientId: plainClientId(act ? user.actorClientId : firstPartyClient),
    act,
    operator: isPlatformOperator(user),
    demo: isDemoSession(user),
    emailVerified: user.emailVerified === true,
    scopes: grantedScopes(user),
  };
}

/**
 * The scopes a token grants. The wallet grant has two spellings: the scope,
 * or an `authorization_details` entry of the wallet's type (RFC 9396) that
 * carries the limits. Either is the grant, as AgentTokenGuard reads it.
 */
function grantedScopes(user: Record<string, any>): string[] {
  const scopes: string[] = Array.isArray(user.scopes) ? user.scopes : [];
  const detailed =
    Array.isArray(user.authorizationDetails) &&
    user.authorizationDetails.some((detail) => detail?.type === WALLET_GRANT_TYPE);
  return detailed && !scopes.includes(WALLET_SCOPE) ? [...scopes, WALLET_SCOPE] : scopes;
}

/** The principal's kind as an operator reads it in a report. */
export function principalLabel(principal: Principal): string {
  if (principal.demo) return 'demo';
  if (principal.operator && principal.kind === 'person') return 'operator';
  return principal.kind;
}
