import { ConfigService } from '@nestjs/config';
import { billingBaseUrl } from '../auth/token-contract';
import { isDemoSession } from '../auth/demo-session';
import { isPlatformOperator } from '../auth/platform-operator';
import type { TokenAudience } from '../common/access-policy';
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

/** Which of the accepted audiences the token was issued for. */
export type AudienceKind = 'first-party' | TokenAudience | 'other' | 'none';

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

/** The audiences billing tells apart, from configuration. */
export interface AudienceMap {
  /** JWT_AUDIENCE: the first-party client ids. Empty when the audience is not pinned (dev). */
  firstParty: string[];
  mcp: string;
  gatewayPrefix: string;
  walletMcp: string;
  agentWallet: string;
}

export function audienceMap(config: Pick<ConfigService, 'get'>): AudienceMap {
  const base = billingBaseUrl(config);
  return {
    firstParty: (config.get<string>('JWT_AUDIENCE') ?? '')
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean),
    mcp: `${base}/mcp`,
    gatewayPrefix: `${base}/mcp/s/`,
    walletMcp: `${base}/mcp/wallet`,
    agentWallet: `${base}/v1/agent-wallet`,
  };
}

/**
 * A token issued for one of billing's own resources is that, even when it
 * also names a first-party client: the narrower reading wins.
 */
export function audienceKind(
  audience: string[] | undefined,
  map: AudienceMap,
): { kind: AudienceKind; firstPartyClient: string | null } {
  const values = audience ?? [];
  const firstPartyClient = values.find((a) => map.firstParty.includes(a)) ?? null;
  const is = (kind: AudienceKind) => ({ kind, firstPartyClient });
  if (values.some((a) => a.startsWith(map.gatewayPrefix))) return is('mcp-gateway');
  if (values.includes(map.mcp)) return is('mcp');
  if (values.includes(map.walletMcp)) return is('wallet-mcp');
  if (values.includes(map.agentWallet)) return is('agent-wallet');
  if (firstPartyClient) return is('first-party');
  // Without JWT_AUDIENCE (never in production) the strategy accepts any
  // audience, and a token for no resource of billing's is a session token.
  if (map.firstParty.length === 0 && !values.some((a) => /^https?:\/\//i.test(a))) {
    return is('first-party');
  }
  return is('other');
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
