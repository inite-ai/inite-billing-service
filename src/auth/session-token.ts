import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ExecutionContext } from '@nestjs/common';
import { audienceKind, audienceMap, type AudienceMap } from './token-audience';
import { ACCESS_POLICY_DENIED, declaredAccess } from '../common/access-policy';

/**
 * Which tokens the REST routes take.
 *
 * One strategy verifies every token, and its `aud` allow-list has to hold the
 * first-party client ids and billing's own OAuth resources (the MCP endpoint,
 * a gateway slug, the wallet MCP, the agent wallet API) side by side. Each of
 * those resources has a guard of its own that asks for its own audience. The
 * REST routes had no such check, so a token issued for a resource was also a
 * session on them.
 *
 * A route behind JwtAuthGuard or JwtOrServiceGuard is for a person signed in
 * to a first-party application. It takes a token only when:
 *  - its audience is a first-party client id (JWT_AUDIENCE), and none of
 *    billing's resources: a token for a resource is for that resource alone;
 *  - nobody acts for the person: a token with `act` belongs to an application
 *    or agent the person connected, and what that may do is what the resource
 *    it was issued for offers.
 *
 * The exception is a route whose declared policy has a `token` door (`/mcp`,
 * `/mcp/s/:slug`): its resource guard decides the audience.
 *
 * This holds in every ACCESS_POLICY_MODE: it is the guard, not the comparison
 * with the declared policy.
 */
export type SessionTokenRefusal = 'acts_for_person' | 'audience_not_first_party';

interface TokenUser {
  isService?: unknown;
  actor?: unknown;
  audience?: string[];
}

/** Why this verified token is not a first-party session, or null when it is one. */
export function sessionTokenRefusal(
  user: TokenUser | null | undefined,
  audiences: AudienceMap,
): SessionTokenRefusal | null {
  // A service key is the product's own identity, not a token.
  if (!user || user.isService) return null;
  if (typeof user.actor === 'string' && user.actor !== '') return 'acts_for_person';
  const audience = Array.isArray(user.audience) ? user.audience : [];
  return audienceKind(audience, audiences).kind === 'first-party'
    ? null
    : 'audience_not_first_party';
}

const DETAIL: Record<SessionTokenRefusal, string> = {
  acts_for_person:
    'A token an application or agent holds for a person is not accepted on this route',
  audience_not_first_party:
    'This token was issued for another resource and is not accepted on this route',
};

export function sessionTokenRefused(reason: SessionTokenRefusal): ForbiddenException {
  return new ForbiddenException({
    statusCode: 403,
    error: ACCESS_POLICY_DENIED,
    message: DETAIL[reason],
    reason,
  });
}

/** Whether the route's declared policy takes a token issued for one of billing's resources. */
export function takesResourceToken(context: ExecutionContext | undefined): boolean {
  if (!context) return false;
  const declared = declaredAccess(context.getHandler(), context.getClass());
  return Boolean(declared?.policy.some((door) => door.door === 'token'));
}

/** The audiences of this installation, read once per guard. */
export class SessionTokens {
  private audiences: AudienceMap | null = null;

  constructor(private readonly config: Pick<ConfigService, 'get'>) {}

  /** Refuses a verified token that is not a first-party session. */
  require(user: TokenUser | null | undefined): void {
    this.audiences ??= audienceMap(this.config);
    const reason = sessionTokenRefusal(user, this.audiences);
    if (reason) throw sessionTokenRefused(reason);
  }
}
