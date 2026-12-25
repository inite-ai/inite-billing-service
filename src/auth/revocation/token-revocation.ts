import { Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import {
  createRevocationReader,
  type RevocableClaims,
  type RevocationReader,
} from './revocation-reader';

/**
 * A token INITE Auth signed is good until its `exp`, whatever happened to the
 * account since. Auth publishes what changed at
 * `{AUTH_SERVICE_URL}/v1/oauth/revocations` (an account disabled, its sessions
 * ended, a client suspended), and both verifiers here ask before admitting:
 * JwtStrategy for a person's or an agent's token, ServiceTokenGuard for a
 * service's. `revocation-reader.ts` is INITE Auth's reference reader, copied
 * byte for byte from `packages/resource/src/revocation.ts`.
 *
 * Billing is money, so every check is a sensitive one: with the feed
 * unreachable tokens are admitted for the grace the feed states (60 s by
 * default) and then refused with 503 until it answers. An Auth that has no
 * feed yet (404) is not an outage and refuses nothing.
 *
 * Asked only where the keys come from Auth's JWKS. The HS256 lane
 * (`JWT_SECRET` outside production) has no issuer to ask.
 */
interface Reads {
  get<T = string>(key: string): T | undefined;
}

const logger = new Logger('TokenRevocation');
const readers = new Map<string, RevocationReader>();

/** The process's reader for this deployment's Auth, or null on the HS256 lane. */
export function revocationReader(config: Reads): RevocationReader | null {
  const base = config.get<string>('AUTH_SERVICE_URL')?.replace(/\/+$/, '');
  const hs256 =
    !!config.get<string>('JWT_SECRET') && config.get<string>('NODE_ENV') !== 'production';
  if (!base || hs256) return null;
  let reader = readers.get(base);
  if (!reader) {
    let warnedAt = 0;
    reader = createRevocationReader({
      issuer: base,
      onStale: (stale) => {
        if (Date.now() - warnedAt < 60_000) return;
        warnedAt = Date.now();
        logger.error(
          `revocation feed unavailable (${stale.cause}) for ${Math.round(stale.staleForMs / 1000)}s: ` +
            (stale.closed ? 'tokens are refused' : 'tokens are admitted on the last list read'),
        );
      },
    });
    readers.set(base, reader);
  }
  return reader;
}

/** Test seam: forget every reader. */
export function resetRevocationReaders(): void {
  readers.clear();
}

/**
 * Refuses a verified token the feed is ahead of: 401 when it was revoked,
 * 503 when the feed has not answered for longer than the grace.
 */
export async function assertNotRevoked(
  claims: RevocableClaims,
  reader: RevocationReader | null,
): Promise<void> {
  if (!reader) return;
  const verdict = await reader.check(claims, { sensitive: true });
  if (!verdict.refused) return;
  if (verdict.why === 'revoked') throw new UnauthorizedException('Token revoked');
  throw new ServiceUnavailableException('Revocation state is unavailable');
}
