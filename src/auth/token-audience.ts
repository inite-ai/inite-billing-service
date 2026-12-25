import { ConfigService } from '@nestjs/config';
import type { TokenAudience } from '../common/access-policy';
import { billingBaseUrl } from './token-contract';

/**
 * Which of the audiences billing accepts a token was issued for: a
 * first-party client id (JWT_AUDIENCE) or one of billing's own OAuth
 * resources. The guards read it to keep a token on the resource it was issued
 * for (session-token.ts); the access-policy comparison reads it to name the
 * caller (src/access/principal.ts).
 */

/** Which of the accepted audiences the token was issued for. */
export type AudienceKind = 'first-party' | TokenAudience | 'other' | 'none';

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
