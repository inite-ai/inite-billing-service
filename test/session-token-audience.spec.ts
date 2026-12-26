import 'reflect-metadata';
import * as request from 'supertest';
import { sign } from 'jsonwebtoken';
import { ExecutionContext, INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { audienceMap } from '../src/auth/token-audience';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { JwtOrServiceGuard } from '../src/auth/guards/jwt-or-service.guard';
import { sessionTokenRefusal, takesResourceToken } from '../src/auth/session-token';
import { JwtPayload, JwtStrategy } from '../src/auth/strategies/jwt.strategy';
import { ACCESS_POLICY_DENIED } from '../src/common/access-policy';
import { PROBLEM_BASE } from '../src/common/problem/problem-catalogue';
import { ProblemDetailsFilter } from '../src/common/problem/problem.filter';
import { ProblemSettingsService } from '../src/common/problem/problem-settings.service';
import { PrismaService } from '../src/common/services/prisma.service';
import { McpToolsService } from '../src/mcp/mcp-tools.service';
import { routesOf, type RouteRecord } from './support/route-inventory';

/**
 * REST session routes accept only tokens issued for the REST audience.
 *
 * One strategy verifies every token, and its `aud` allow-list holds the
 * first-party client ids beside billing's own OAuth resources. A token issued
 * for one of those resources (the MCP endpoint, a gateway slug, the wallet
 * MCP, the agent wallet API), or one an application holds for a person
 * (`act`), is refused by JwtAuthGuard and JwtOrServiceGuard on every route
 * that is not that resource, whatever ACCESS_POLICY_MODE is: nothing here
 * mounts the policy interceptor.
 *
 * The routes are read from the application's own metadata and called over
 * HTTP with tokens the real strategy verifies.
 */
const SECRET = 'test-secret';
const BASE = 'https://billing.test';
const FIRST_PARTY = 'inite-billing';
const env: Record<string, string> = {
  JWT_SECRET: SECRET,
  NODE_ENV: 'test',
  FRONTEND_URL: BASE,
  JWT_AUDIENCE: `${FIRST_PARTY},atlas`,
};
const config = { get: (key: string) => env[key] } as unknown as ConfigService;

const PERSON = 'did:key:z6MkpersonAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const CLIENT = 'dcr_0123456789abcdef0123456789abcdef';
const ACT = { sub: `did:web:auth.test:agents:${CLIENT}`, client_id: CLIENT };

const TOKENS = {
  /** The billing frontend's session. */
  session: { sub: PERSON, aud: FIRST_PARTY },
  /** A product forwarding its signed-in person's token. */
  product: { sub: PERSON, aud: 'atlas' },
  /** A connected application's token for the MCP endpoint. */
  mcpApp: { sub: PERSON, aud: `${BASE}/mcp`, scope: 'billing:account', act: ACT },
  /** The person's own token for the MCP endpoint. */
  mcpPerson: { sub: PERSON, aud: `${BASE}/mcp`, scope: 'billing:account' },
  /** For the MCP endpoint and a first-party client at once: the resource wins. */
  mcpAndFirstParty: { sub: PERSON, aud: [FIRST_PARTY, `${BASE}/mcp`], scope: 'billing:account' },
  /**
   * For a gateway slug. The strategy's allow-list does not hold slug URLs, so
   * with JWT_AUDIENCE set this one is refused before any guard reads it.
   */
  gateway: { sub: PERSON, aud: `${BASE}/mcp/s/search`, act: ACT },
  walletAgent: { sub: PERSON, aud: `${BASE}/mcp/wallet`, scope: 'wallet:pay', act: ACT },
  selfAgent: { sub: `did:web:auth.test:agents:${CLIENT}`, aud: `${BASE}/v1/agent-wallet` },
  /** A first-party audience, but held by an application acting for the person. */
  firstPartyApp: { sub: PERSON, aud: FIRST_PARTY, act: ACT },
} satisfies Record<string, JwtPayload>;

type TokenKind = keyof typeof TOKENS;
const NOT_A_SESSION: TokenKind[] = [
  'mcpApp',
  'mcpPerson',
  'mcpAndFirstParty',
  'gateway',
  'walletAgent',
  'selfAgent',
  'firstPartyApp',
];

const bearer = (kind: TokenKind) =>
  `Bearer ${sign(TOKENS[kind] as object, SECRET, { algorithm: 'HS256', expiresIn: 60 })}`;

const SERVICE_KEY = 'sk_test_service';

/** The guards that take a person's token and hand it to a REST handler. */
const SESSION_GUARDS = [
  'JwtAuthGuard',
  'JwtOrServiceGuard',
  'CheckoutLinkOrJwtGuard',
  'CheckoutLinkOrJwtOrServiceGuard',
];

const verbOf = (route: RouteRecord) =>
  (route.method === 'ALL' ? 'post' : route.method.toLowerCase()) as
    'get' | 'post' | 'put' | 'patch' | 'delete';
const pathOf = (route: RouteRecord) =>
  route.path.replace(/:[A-Za-z0-9_]+/g, '11111111-1111-4111-8111-111111111111');

describe('sessionTokenRefusal', () => {
  const audiences = audienceMap(config);
  const user = (claims: { audience?: string[]; actor?: string }) => ({
    userId: PERSON,
    ...claims,
  });

  it('takes a first-party audience with nobody acting for the person', () => {
    expect(sessionTokenRefusal(user({ audience: [FIRST_PARTY] }), audiences)).toBeNull();
    expect(sessionTokenRefusal(user({ audience: ['atlas'] }), audiences)).toBeNull();
  });

  it('refuses each of billing’s own resources, alone or beside a first-party client', () => {
    for (const resource of [
      `${BASE}/mcp`,
      `${BASE}/mcp/s/search`,
      `${BASE}/mcp/wallet`,
      `${BASE}/v1/agent-wallet`,
    ]) {
      expect(sessionTokenRefusal(user({ audience: [resource] }), audiences)).toBe(
        'audience_not_first_party',
      );
      expect(sessionTokenRefusal(user({ audience: [FIRST_PARTY, resource] }), audiences)).toBe(
        'audience_not_first_party',
      );
    }
  });

  it('refuses an audience that is no first-party client, and none at all', () => {
    expect(sessionTokenRefusal(user({ audience: [CLIENT] }), audiences)).toBe(
      'audience_not_first_party',
    );
    expect(sessionTokenRefusal(user({ audience: [] }), audiences)).toBe('audience_not_first_party');
    expect(sessionTokenRefusal(user({}), audiences)).toBe('audience_not_first_party');
  });

  it('refuses a token with `act`, whatever its audience', () => {
    expect(sessionTokenRefusal(user({ audience: [FIRST_PARTY], actor: ACT.sub }), audiences)).toBe(
      'acts_for_person',
    );
    expect(
      sessionTokenRefusal(user({ audience: [`${BASE}/mcp`], actor: ACT.sub }), audiences),
    ).toBe('acts_for_person');
  });

  it('is not about a service key', () => {
    expect(sessionTokenRefusal({ isService: true }, audiences)).toBeNull();
    expect(sessionTokenRefusal(undefined, audiences)).toBeNull();
  });

  it('without JWT_AUDIENCE (never in production) a token for no resource is a session', () => {
    const unpinned = audienceMap({ get: (key: string) => ({ FRONTEND_URL: BASE })[key] } as any);
    expect(sessionTokenRefusal(user({}), unpinned)).toBeNull();
    expect(sessionTokenRefusal(user({ audience: ['any-client'] }), unpinned)).toBeNull();
    expect(sessionTokenRefusal(user({ audience: [`${BASE}/mcp`] }), unpinned)).toBe(
      'audience_not_first_party',
    );
    expect(sessionTokenRefusal(user({ audience: ['https://other.test/mcp'] }), unpinned)).toBe(
      'audience_not_first_party',
    );
  });

  it('a route with no context, or no token door, takes no resource token', () => {
    expect(takesResourceToken(undefined)).toBe(false);
    class Plain {
      handler() {}
    }
    expect(
      takesResourceToken({
        getHandler: () => Plain.prototype.handler,
        getClass: () => Plain,
      } as unknown as ExecutionContext),
    ).toBe(false);
  });
});

describe('REST session routes and tokens issued for another resource', () => {
  const routes = routesOf(AppModule).filter((route) =>
    route.guards.some((guard) => SESSION_GUARDS.includes(guard)),
  );
  const resourceRoutes = routes.filter((route) => route.policy?.some((d) => d.door === 'token'));
  const sessionRoutes = routes.filter((route) => !resourceRoutes.includes(route));
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [...new Set(routes.map((route) => route.controllerClass))],
      providers: [
        { provide: ConfigService, useValue: config },
        {
          provide: PrismaService,
          useValue: {
            service: {
              findUnique: async ({ where }: any) =>
                where.apiKey === SERVICE_KEY
                  ? { id: 'svc-1', code: 'product', isActive: true }
                  : null,
            },
          },
        },
        { provide: McpToolsService, useValue: { listFor: () => [] } },
        { provide: ProblemSettingsService, useValue: { legacyMembers: () => true } },
        { provide: APP_FILTER, useClass: ProblemDetailsFilter },
        JwtStrategy,
        JwtAuthGuard,
        JwtOrServiceGuard,
      ],
    })
      // The services behind the routes are not what is tested.
      .useMocker(() => ({}))
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  const call = (route: RouteRecord, headers: Record<string, string>) =>
    request(app.getHttpServer())[verbOf(route)](pathOf(route)).set(headers).send({});
  const refused = (res: request.Response) =>
    res.status === 403 && res.body?.code === ACCESS_POLICY_DENIED;

  it('finds the session routes, and the two that are a resource of their own', () => {
    expect(resourceRoutes.map((route) => route.key).sort()).toEqual([
      'ALL /mcp',
      'ALL /mcp/s/:slug',
    ]);
    expect(sessionRoutes.length).toBeGreaterThan(150);
    expect(sessionRoutes.map((route) => route.key)).toEqual(
      expect.arrayContaining([
        'GET /v1/credits/me',
        'GET /v1/credits/features',
        'GET /v1/assistant/actions',
        'POST /v1/assistant/chat',
        'POST /v1/checkout/sessions',
        'POST /v1/subscriptions/cancel',
        'GET /v1/wallet',
      ]),
    );
  });

  it.each([
    ['GET /v1/credits/me', 'get', '/v1/credits/me'],
    ['GET /v1/assistant/actions', 'get', '/v1/assistant/actions'],
    ['POST /v1/assistant/chat', 'post', '/v1/assistant/chat'],
    ['GET /v1/credits/features', 'get', '/v1/credits/features'],
  ] as const)('%s refuses a token issued for the MCP endpoint', async (_key, verb, path) => {
    for (const kind of ['mcpApp', 'mcpPerson'] as const) {
      const res = await request(app.getHttpServer())
        [verb](path)
        .set({ authorization: bearer(kind) })
        .send({ message: 'hello' });
      expect(res.status).toBe(403);
      expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
      expect(res.body).toMatchObject({
        type: `${PROBLEM_BASE}${ACCESS_POLICY_DENIED}`,
        status: 403,
        code: ACCESS_POLICY_DENIED,
        reason: kind === 'mcpApp' ? 'acts_for_person' : 'audience_not_first_party',
      });
    }
  });

  it('refuses every token that is not a first-party session, on every session route', async () => {
    const let_in: string[] = [];
    for (const route of sessionRoutes) {
      for (const kind of NOT_A_SESSION) {
        const res = await call(route, { authorization: bearer(kind) });
        const unverified = kind === 'gateway' && res.status === 401;
        if (!refused(res) && !unverified) let_in.push(`${kind}: ${route.key} → ${res.status}`);
      }
    }
    expect(let_in).toEqual([]);
  }, 240_000);

  it('refuses no first-party session, the frontend’s or a product’s', async () => {
    const turnedAway: string[] = [];
    for (const route of routes) {
      for (const kind of ['session', 'product'] as const) {
        const res = await call(route, { authorization: bearer(kind) });
        if (refused(res) || res.status === 401) {
          // The MCP endpoint asks for its own audience, as it always did.
          if (route.key === 'ALL /mcp' && res.status === 401) continue;
          // A session, but this route is for a service key or an operator.
          if (
            route.guards.includes('ServiceOrOperatorGuard') &&
            res.body?.reason === 'not_operator'
          )
            continue;
          turnedAway.push(`${kind}: ${route.key} → ${res.status}`);
        }
      }
    }
    expect(turnedAway).toEqual([]);
  }, 240_000);

  it('leaves a service key what it was, whatever token rides with it', async () => {
    const keyed = routes.filter((route) =>
      route.guards.some(
        (guard) => guard === 'JwtOrServiceGuard' || guard === 'CheckoutLinkOrJwtOrServiceGuard',
      ),
    );
    expect(keyed.length).toBeGreaterThanOrEqual(20);
    const turnedAway: string[] = [];
    for (const route of keyed) {
      const withKey: Array<Record<string, string>> = [
        { 'x-api-key': SERVICE_KEY },
        { 'x-api-key': SERVICE_KEY, authorization: bearer('mcpApp') },
      ];
      for (const headers of withKey) {
        const res = await call(route, headers);
        if (refused(res) || res.status === 401) turnedAway.push(`${route.key} → ${res.status}`);
      }
    }
    expect(turnedAway).toEqual([]);
  }, 120_000);

  it('still answers 401 to no token and to a bad one', async () => {
    for (const headers of [{}, { authorization: 'Bearer not-a-token' }, { 'x-api-key': 'sk_no' }]) {
      const res = await request(app.getHttpServer()).get('/v1/credits/me').set(headers);
      expect(res.status).toBe(401);
    }
  });

  describe('the MCP endpoint', () => {
    const initialize = (headers: Record<string, string>) =>
      request(app.getHttpServer())
        .post('/mcp')
        .set({ accept: 'application/json, text/event-stream', ...headers })
        .send({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test', version: '0' },
          },
        });

    it('still takes a token issued for it, with or without `act`', async () => {
      for (const kind of ['mcpApp', 'mcpPerson'] as const) {
        const res = await initialize({ authorization: bearer(kind) });
        expect(res.status).toBe(200);
        expect(res.text).toContain('"serverInfo"');
      }
    });

    it('still takes a service key', async () => {
      expect((await initialize({ 'x-api-key': SERVICE_KEY })).status).toBe(200);
    });

    it('still refuses a first-party session, as its own guard always did', async () => {
      const res = await initialize({ authorization: bearer('session') });
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toContain('resource_metadata=');
    });
  });

  it('the gateway still decides its own audience', async () => {
    const gateway = resourceRoutes.find((route) => route.key === 'ALL /mcp/s/:slug')!;
    for (const kind of ['mcpApp', 'mcpPerson', 'session', 'product'] as const) {
      const res = await request(app.getHttpServer())
        .post('/mcp/s/search')
        .set({ authorization: bearer(kind) })
        .send({});
      expect(refused(res)).toBe(false);
      expect(res.status).not.toBe(401);
    }
    expect(gateway.guards).toEqual(['JwtOrServiceGuard', 'McpGatewayResourceGuard']);
  });

  it('the gateway refuses a first-party token held by an application, and asks for one of its own', async () => {
    const res = await request(app.getHttpServer())
      .post('/mcp/s/search')
      .set({ authorization: bearer('firstPartyApp') })
      .send({});
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain(
      `resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp/s/search"`,
    );
  });

  it.each(['/mcp', '/mcp/s/search'])(
    '%s refuses a token whose subject is a machine client or an agent on its own',
    async (path) => {
      for (const sub of [CLIENT, `did:web:auth.test:agents:${CLIENT}`]) {
        const token = sign({ sub, aud: `${BASE}/mcp`, scope: 'billing:account' }, SECRET, {
          algorithm: 'HS256',
          expiresIn: '5m',
        });
        const res = await request(app.getHttpServer())
          .post(path)
          .set({ authorization: `Bearer ${token}` })
          .send({});
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject({
          error: ACCESS_POLICY_DENIED,
          reason: 'subject_not_admitted',
        });
      }
    },
  );
});
