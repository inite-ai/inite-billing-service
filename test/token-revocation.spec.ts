import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { JwtStrategy } from '../src/auth/strategies/jwt.strategy';
import {
  createRevocationReader,
  revocationHash,
  type RevocationEntry,
} from '../src/auth/revocation/revocation-reader';
import {
  assertNotRevoked,
  resetRevocationReaders,
  revocationReader,
} from '../src/auth/revocation/token-revocation';

interface Vectors {
  entries: Array<{ kind: 'sub' | 'client'; identifier: string; nbf: number }>;
  cases: Array<{ name: string; claims: Record<string, unknown>; refused: boolean }>;
}
/** INITE Auth's cases for every port of the check (packages/resource/src/revocation.vectors.json). */
const vectors = JSON.parse(
  readFileSync(join(__dirname, 'fixtures/revocation.vectors.json'), 'utf8'),
) as Vectors;

/**
 * A token INITE Auth signed keeps verifying after its account is disabled or
 * its client suspended. Billing asks Auth's revocation feed before admitting
 * one, and because it is money it does not admit on a guess: with the feed
 * unreachable past its grace the answer is 503, not a pass.
 */
const AUTH = 'https://auth-api.test';
const nowS = () => Math.floor(Date.now() / 1000);

function feed() {
  const state = {
    status: 200,
    up: true,
    entries: [] as RevocationEntry[],
    clockMs: Date.now(),
    calls: [] as string[],
  };
  const fetchFn = (async (url: string) => {
    state.calls.push(String(url));
    if (!state.up) throw new TypeError('fetch failed');
    if (state.status !== 200) return new Response('{}', { status: state.status });
    return Response.json({
      reset: true,
      poll_seconds: 5,
      fail_closed_after_seconds: 60,
      entries: state.entries,
    });
  }) as unknown as typeof fetch;
  const reader = createRevocationReader({
    issuer: AUTH,
    fetch: fetchFn,
    now: () => state.clockMs,
    onStale: () => undefined,
  });
  return { state, reader, fetchFn };
}

describe('the reader is the one INITE Auth publishes', () => {
  it.each(vectors.cases)('$name', async ({ claims, refused }) => {
    const { state, reader } = feed();
    state.entries = await Promise.all(
      vectors.entries.map(async (e) => ({
        k: e.kind,
        h: await revocationHash(e.kind, e.identifier),
        nbf: e.nbf,
      })),
    );
    expect((await reader.check(claims)).refused).toBe(refused);
  });
});

describe('assertNotRevoked', () => {
  it('401 for a token signed before its account was disabled; a later one passes', async () => {
    const { state, reader } = feed();
    state.entries = [{ k: 'sub', h: await revocationHash('sub', 'did:key:gone'), nbf: nowS() }];
    await expect(
      assertNotRevoked({ sub: 'did:key:gone', iat: nowS() - 60 }, reader),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      assertNotRevoked({ sub: 'did:key:gone', iat: nowS() }, reader),
    ).resolves.toBeUndefined();
    await expect(
      assertNotRevoked({ sub: 'did:key:other', iat: 1 }, reader),
    ).resolves.toBeUndefined();
  });

  it('401 for a suspended service client and for an agent client acting for a person', async () => {
    const { state, reader } = feed();
    // One reading of the clock for the entry and both tokens. Read again for
    // each, a second that ticked over in between made a token issued at the
    // entry's `nbf`, which is admitted, and the test failed about once in a
    // few hundred runs.
    const now = nowS();
    state.entries = [{ k: 'client', h: await revocationHash('client', 'svc-bad'), nbf: now + 1 }];
    await expect(
      assertNotRevoked({ sub: 'svc-bad', client_id: 'svc-bad', iat: now }, reader),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      assertNotRevoked(
        { sub: 'did:key:u', act: { sub: 'did:web:agent', client_id: 'svc-bad' }, iat: now },
        reader,
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('with the feed unreachable: admitted for the grace, then 503 until it answers', async () => {
    const { state, reader } = feed();
    const claims = { sub: 'did:key:u', iat: nowS() };
    await assertNotRevoked(claims, reader);
    state.up = false;
    state.clockMs += 30_000;
    await expect(assertNotRevoked(claims, reader)).resolves.toBeUndefined();
    state.clockMs += 31_000;
    await expect(assertNotRevoked(claims, reader)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    state.up = true;
    state.clockMs += 5_001;
    await expect(assertNotRevoked(claims, reader)).resolves.toBeUndefined();
  });

  it('an Auth that has no feed yet (404) refuses nothing, however long', async () => {
    const { state, reader } = feed();
    state.status = 404;
    await assertNotRevoked({ sub: 'did:key:u', iat: 1 }, reader);
    state.clockMs += 3_600_000;
    await expect(assertNotRevoked({ sub: 'did:key:u', iat: 1 }, reader)).resolves.toBeUndefined();
  });

  it('no reader (the HS256 lane) admits without asking', async () => {
    await expect(assertNotRevoked({ sub: 'did:key:u' }, null)).resolves.toBeUndefined();
  });
});

describe('which deployment asks', () => {
  const cfg = (env: Record<string, string | undefined>) => ({ get: (k: string) => env[k] }) as any;
  beforeEach(resetRevocationReaders);

  it('production with AUTH_SERVICE_URL: one reader per process', () => {
    const config = cfg({
      NODE_ENV: 'production',
      AUTH_SERVICE_URL: `${AUTH}/`,
      JWT_SECRET: 'ignored-in-production',
    });
    const reader = revocationReader(config);
    expect(reader).not.toBeNull();
    expect(revocationReader(config)).toBe(reader);
  });

  it('JWT_SECRET outside production, or no AUTH_SERVICE_URL: none', () => {
    expect(
      revocationReader(cfg({ NODE_ENV: 'test', JWT_SECRET: 's', AUTH_SERVICE_URL: AUTH })),
    ).toBeNull();
    expect(revocationReader(cfg({ NODE_ENV: 'test' }))).toBeNull();
  });
});

describe('JwtStrategy.validate', () => {
  const original = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = original;
    resetRevocationReaders();
  });
  const strategy = () =>
    new JwtStrategy({
      get: (k: string) =>
        (
          ({ AUTH_SERVICE_URL: AUTH, NODE_ENV: 'development', JWT_ISSUER: AUTH }) as Record<
            string,
            string
          >
        )[k],
    } as any);

  it('refuses a verified payload of a disabled account, asking Auth at /v1/oauth/revocations', async () => {
    const { state, fetchFn } = feed();
    state.entries = [{ k: 'sub', h: await revocationHash('sub', 'did:key:gone'), nbf: nowS() }];
    globalThis.fetch = fetchFn;
    await expect(
      strategy().validate({ sub: 'did:key:gone', iat: nowS() - 5 } as any),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(state.calls[0]).toBe(`${AUTH}/v1/oauth/revocations`);
  });

  it('admits the payload of an account in good standing, unchanged', async () => {
    globalThis.fetch = feed().fetchFn;
    const user = await strategy().validate({
      sub: 'did:key:fine',
      iat: nowS(),
      scope: 'a b',
    } as any);
    expect(user).toMatchObject({ userId: 'did:key:fine', scopes: ['a', 'b'] });
  });
});
