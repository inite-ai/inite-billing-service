import 'reflect-metadata';
import * as request from 'supertest';
import { sign } from 'jsonwebtoken';
import {
  ArgumentsHost,
  Catch,
  ExecutionContext,
  INestApplication,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Observable, lastValueFrom, of } from 'rxjs';
import { AppModule } from '../src/app.module';
import { AccessObservationsService } from '../src/access/access-observations.service';
import {
  ACCESS_POLICY_DENIED,
  AccessPolicyInterceptor,
} from '../src/access/access-policy.interceptor';
import {
  AccessSettingsService,
  type AccessPolicyMode,
} from '../src/access/access-settings.service';
import { AccessStore } from '../src/access/access-store';
import { evaluate } from '../src/access/evaluate';
import { audienceMap, principalOf } from '../src/access/principal';
import { groupOf } from '../src/access/access-routes';
import { acceptedAudiences } from '../src/auth/token-contract';
import { JwtPayload, JwtStrategy } from '../src/auth/strategies/jwt.strategy';
import { describePolicy } from '../src/common/access-policy';
import { ProblemDetailsFilter } from '../src/common/problem/problem.filter';
import { ProblemSettingsService } from '../src/common/problem/problem-settings.service';
import { PrismaService } from '../src/common/services/prisma.service';
import { CHECKOUT_LINK_HEADER } from '../src/checkout/checkout-link';
import { serviceApiAudience } from '../src/service-api/service-token.guard';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { JwtOrServiceGuard } from '../src/auth/guards/jwt-or-service.guard';
import { ServiceAuthGuard } from '../src/auth/guards/service-auth.guard';
import { ServiceTokenGuard } from '../src/service-api/service-token.guard';
import { routesOf, type RouteRecord } from './support/route-inventory';

type Class = new (...args: any[]) => unknown;

/**
 * A declared policy is what the route's guards hold.
 *
 * `@Access(...)` without `{ enforced: false }` says the guards on the route
 * admit the callers the policy names and nobody else. This suite checks that
 * statement against the guards themselves: every registered controller is
 * mounted with its real guards, the real token strategy and the real service
 * guards, and each route is called over HTTP by every kind of caller there
 * is. The handlers are not run: an interceptor answers in their place, so a
 * request it sees is one the guards admitted, and nothing else is measured.
 *
 * For every route whose policy is not a target:
 *  - a caller the guards admit is one the policy admits. A guard that lets in
 *    somebody the declaration does not name fails here, which is what the
 *    marker `enforced: false` used to be trusted for;
 *  - a caller the policy admits is one the guards admit, except where a
 *    guard is knowingly the narrower of the two (listed below).
 *
 * One rule is left to the mode on every route and is checked as that, not
 * as a difference: whose token it is (`SUBJECT_RULE` below).
 *
 * The policy's answer is computed the way the interceptor in src/access
 * computes it: from what the guards left on the request when they admitted
 * it, and from the caller's verified credential when they did not.
 */
const SECRET = 'test-secret';
const BASE = 'https://billing.test';
const ISSUER = 'https://auth.test';
const FIRST_PARTY = 'inite-billing';
const env: Record<string, string> = {
  JWT_SECRET: SECRET,
  JWT_ISSUER: ISSUER,
  NODE_ENV: 'test',
  FRONTEND_URL: BASE,
  JWT_AUDIENCE: `${FIRST_PARTY},atlas`,
};
const config = { get: (key: string) => env[key] } as unknown as ConfigService;
const AUDIENCES = audienceMap(config);

const PERSON = 'did:key:z6MkpersonAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const CLIENT = 'dcr_0123456789abcdef0123456789abcdef';
const AGENT = `did:web:auth.test:agents:${CLIENT}`;
const ACT = { sub: AGENT, client_id: CLIENT };
const DEMO_ORG = 'a7a71c00-de00-4000-8000-000000000001';

const SERVICE_KEY = 'sk_test_placeholder_product';
const SERVICE_CLIENT = 'svc_product';
const SERVICE = { id: 'svc-1', code: 'product', isActive: true, authClientId: SERVICE_CLIENT };
const LINK = 'link-token-placeholder';

const session = (claims: Partial<JwtPayload> = {}): JwtPayload => ({
  sub: PERSON,
  aud: FIRST_PARTY,
  email: 'person@example.test',
  email_verified: true,
  ...claims,
});

/** Every kind of caller, as the claims of its token or the credential it sends. */
const TOKENS = {
  person: session(),
  personUnverified: session({ email_verified: false }),
  personOfAProduct: session({ aud: 'atlas' }),
  operator: session({ platform_role: 'superadmin' }),
  demo: session({ demo: true }),
  demoByOrganisation: session({ org_id: DEMO_ORG }),
  demoOperator: session({ platform_role: 'superadmin', demo: true }),
  /** An application the person connected, holding a first-party token for them. */
  firstPartyApp: session({ act: ACT }),
  /** An OAuth client acting as itself with a first-party audience. */
  firstPartyClient: session({ sub: CLIENT, email: undefined, email_verified: false }),
  firstPartyClientOperator: session({ sub: CLIENT, platform_role: 'superadmin' }),
  /** An agent on its own identity with a first-party audience. */
  firstPartyAgent: session({ sub: AGENT, email: undefined, email_verified: false }),
  mcpPerson: session({ aud: `${BASE}/mcp`, scope: 'billing:account' }),
  mcpPersonNoScope: session({ aud: `${BASE}/mcp` }),
  mcpApp: session({ aud: `${BASE}/mcp`, scope: 'billing:account', act: ACT }),
  mcpOperator: session({
    aud: `${BASE}/mcp`,
    scope: 'billing:account',
    platform_role: 'superadmin',
  }),
  mcpClient: { sub: CLIENT, aud: `${BASE}/mcp`, scope: 'billing:account' },
  mcpAgent: { sub: AGENT, aud: `${BASE}/mcp`, scope: 'billing:account' },
  walletAgent: session({ aud: `${BASE}/mcp/wallet`, scope: 'wallet:pay', act: ACT }),
  walletAgentNoGrant: session({ aud: `${BASE}/mcp/wallet`, act: ACT }),
  walletSelfAgent: { sub: AGENT, aud: `${BASE}/mcp/wallet` },
  selfAgent: { sub: AGENT, aud: `${BASE}/v1/agent-wallet` },
  agentWalletPerson: session({ aud: `${BASE}/v1/agent-wallet` }),
} satisfies Record<string, JwtPayload>;

const bearer = (claims: object, audience?: string) =>
  `Bearer ${sign({ iss: ISSUER, ...claims, ...(audience ? { aud: audience } : {}) }, SECRET, {
    algorithm: 'HS256',
    expiresIn: 300,
  })}`;

const SERVICE_TOKENS = {
  serviceToken: { sub: SERVICE_CLIENT, client_id: SERVICE_CLIENT, scope: 'billing:checkout' },
  serviceTokenCommitments: {
    sub: SERVICE_CLIENT,
    client_id: SERVICE_CLIENT,
    scope: 'billing:commitments',
  },
  serviceTokenNoScope: { sub: SERVICE_CLIENT, client_id: SERVICE_CLIENT, scope: 'openid' },
};

type Caller =
  | { kind: 'anonymous' }
  | { kind: 'link' }
  | { kind: 'key' }
  | { kind: 'token'; claims: JwtPayload }
  | { kind: 'service-token'; claims: { client_id: string; scope: string } };

const CALLERS: Record<string, Caller> = {
  anonymous: { kind: 'anonymous' },
  link: { kind: 'link' },
  serviceKey: { kind: 'key' },
  ...Object.fromEntries(
    Object.entries(TOKENS).map(([name, claims]) => [name, { kind: 'token', claims } as Caller]),
  ),
  ...Object.fromEntries(
    Object.entries(SERVICE_TOKENS).map(([name, claims]) => [
      name,
      { kind: 'service-token', claims } as Caller,
    ]),
  ),
};
const CALLER_NAMES = Object.keys(CALLERS);

function headersOf(caller: Caller): Record<string, string> {
  switch (caller.kind) {
    case 'anonymous':
      return {};
    case 'link':
      return { [CHECKOUT_LINK_HEADER]: LINK };
    case 'key':
      return { 'x-api-key': SERVICE_KEY };
    case 'token':
      return { authorization: bearer(caller.claims) };
    case 'service-token':
      return { authorization: bearer(caller.claims, serviceApiAudience(config)) };
  }
}

/**
 * The caller as the guards leave it on a request, for a caller they refused.
 * A token goes through the real strategy; a product is what the service
 * guards write.
 */
const strategy = new JwtStrategy(config);
async function requestOf(caller: Caller): Promise<{ user?: object; checkoutLinkToken?: string }> {
  switch (caller.kind) {
    case 'anonymous':
      return {};
    case 'link':
      return { checkoutLinkToken: LINK };
    case 'key':
      return {
        user: {
          userId: null,
          roles: ['service'],
          isService: true,
          serviceId: SERVICE.id,
          serviceCode: SERVICE.code,
        },
      };
    case 'token':
      return { user: await strategy.validate(caller.claims) };
    case 'service-token':
      return {
        user: {
          userId: null,
          roles: ['service'],
          isService: true,
          serviceId: SERVICE.id,
          serviceCode: SERVICE.code,
          clientId: caller.claims.client_id,
          scopes: caller.claims.scope.split(' '),
        },
      };
  }
}

const GUARDS_ADMITTED = 'x-guards-admitted';
const SEEN_AS = 'x-seen-as';

/** Thrown in place of running a handler: the guards admitted the request. */
class Admitted extends Error {
  constructor(readonly seen: { handler: string; user: unknown; checkoutLinkToken?: string }) {
    super('admitted');
  }
}

/**
 * Stands in for every handler. It runs after the guards, so a request that
 * reaches it is one they admitted; it answers what they left on the request.
 * It answers through the filter below, so that a handler which writes its
 * own response (`@Res()`) is answered like any other.
 */
@Injectable()
class AdmittedInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext): Observable<unknown> {
    const req = context.switchToHttp().getRequest();
    throw new Admitted({
      handler: context.getHandler().name,
      user: req.user ?? null,
      checkoutLinkToken: req.checkoutLinkToken ? LINK : undefined,
    });
  }
}

/** The application's own filter, which also answers for an admitted request. */
@Catch()
class DoorsFilter extends ProblemDetailsFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    if (!(exception instanceof Admitted)) return super.catch(exception, host);
    host
      .switchToHttp()
      .getResponse()
      .status(200)
      .setHeader(GUARDS_ADMITTED, '1')
      .setHeader(SEEN_AS, Buffer.from(JSON.stringify(exception.seen)).toString('base64'))
      .json({ admitted: true });
  }
}

const verbOf = (method: string) => method.toLowerCase() as 'get' | 'post' | 'put' | 'delete';
const pathOf = (route: RouteRecord) =>
  route.path.replace(/:[A-Za-z0-9_]+/g, '11111111-1111-4111-8111-111111111111');
/** `ALL` is asked as a write and as a read: a demo session may only read. */
const methodsOf = (route: RouteRecord) =>
  route.method === 'ALL' ? ['POST', 'GET'] : [route.method];

interface Answer {
  route: RouteRecord;
  method: string;
  caller: string;
  guards: boolean;
  policy: true | string;
  /** The request as the guards left it, for a request they admitted. */
  seen?: { user?: object; checkoutLinkToken?: string };
}

/**
 * Where a guard is knowingly narrower than the declaration beside it: the
 * policy names the caller and the guard still turns it away. Each entry is a
 * reason, not a route: a new difference fails the suite until it is one of
 * these or the declaration is corrected.
 */
function narrowerByDesign(answer: Answer): string | null {
  const { route, caller } = answer;
  // A checkout link is a proof the guard asks for. The policy is read from
  // what the guards admitted, so it has no refusal for a caller with no link.
  if (caller === 'anonymous' && route.policy!.some((door) => door.door === 'public' && door.proof))
    return 'link';
  return null;
}

/** The comparison of src/access, with the mode given and nothing stored elsewhere. */
function comparison(mode: AccessPolicyMode, groups: Record<string, AccessPolicyMode> = {}) {
  const store = new AccessStore({ client: null } as any);
  const settings = new AccessSettingsService(store);
  const observations = new AccessObservationsService(store);
  jest.spyOn((observations as any).logger, 'warn').mockImplementation();
  const record = jest.spyOn(observations, 'record');
  const interceptor = new AccessPolicyInterceptor(settings, observations, config);
  const ready = store.set('access-policy:settings', JSON.stringify({ mode, groups }));
  return { interceptor, record, ready };
}

/** What the comparison does with a request the guards admitted. */
async function outcome(interceptor: AccessPolicyInterceptor, answer: Answer): Promise<any> {
  const { route, method, seen } = answer;
  const context = {
    getType: () => 'http',
    getHandler: () => route.handlerRef,
    getClass: () => route.controllerClass,
    switchToHttp: () => ({ getRequest: () => ({ method, headers: {}, ...seen }) }),
  } as unknown as ExecutionContext;
  try {
    return await lastValueFrom(
      await interceptor.intercept(context, { handle: () => of({ handled: true }) }),
    );
  } catch (error: any) {
    return { status: error.getStatus?.(), ...error.getResponse?.() };
  }
}

/**
 * The one rule no guard holds on any route, and the mode of the route's
 * group holds on all of them: whose token it is. A token whose subject is
 * an OAuth client acting as itself or an agent on its own identity passes
 * the guards of a route for a person; the comparison counts it in `observe`
 * and refuses it in `enforce`. It has never been counted in production, so
 * it is not refused before it has been. (That such a token is never an
 * operator is held by the guards: auth/platform-operator.ts.)
 */
const SUBJECT_RULE = ['subject_not_person', 'subject_not_admitted'];
const SUBJECT_CALLERS = [
  'firstPartyClient',
  'firstPartyClientOperator',
  'firstPartyAgent',
  'mcpClient',
  'mcpAgent',
];
const heldByTheMode = (answer: Answer) =>
  answer.guards && typeof answer.policy === 'string' && SUBJECT_RULE.includes(answer.policy);

describe('the declared policy of a route is what its guards hold', () => {
  const routes = routesOf(AppModule);
  const enforced = routes.filter((route) => route.policy && route.enforced !== false);
  const answers: Answer[] = [];
  /** A request one handler was asked and another answered. */
  const strays: string[] = [];

  /**
   * Every guard class a route names, and the guards those are built from,
   * as themselves: nothing that decides who gets in is a stand-in.
   */
  const guardClasses = (): Class[] => {
    const found = new Set<Class>([
      JwtAuthGuard,
      JwtOrServiceGuard,
      ServiceAuthGuard,
      ServiceTokenGuard,
    ]);
    for (const route of routes) {
      for (const target of [route.controllerClass, route.handlerRef]) {
        for (const guard of Reflect.getMetadata(GUARDS_METADATA, target) ?? []) {
          if (typeof guard === 'function') found.add(guard);
        }
      }
    }
    return [...found];
  };

  /**
   * One application per controller: a handler is asked through the routes of
   * its own controller, in the order they are declared, and no route of
   * another controller stands in front of it.
   */
  async function appOf(controller: Class): Promise<INestApplication> {
    const moduleRef = await Test.createTestingModule({
      controllers: [controller],
      providers: [
        { provide: ConfigService, useValue: config },
        {
          provide: PrismaService,
          useValue: {
            service: {
              findUnique: async ({ where }: any) =>
                where.apiKey === SERVICE_KEY || where.authClientId === SERVICE_CLIENT
                  ? SERVICE
                  : null,
            },
          },
        },
        { provide: ProblemSettingsService, useValue: { legacyMembers: () => true } },
        { provide: APP_FILTER, useClass: DoorsFilter },
        { provide: APP_INTERCEPTOR, useClass: AdmittedInterceptor },
        JwtStrategy,
        ...guardClasses(),
      ],
    })
      // The services behind the handlers are never reached.
      .useMocker(() => ({}))
      .compile();
    const app = moduleRef.createNestApplication({ logger: false });
    await app.init();
    return app;
  }

  beforeAll(async () => {
    for (const controller of new Set(routes.map((route) => route.controllerClass))) {
      const own = routes.filter((route) => route.controllerClass === controller && route.policy);
      if (own.length === 0) continue;
      const app = await appOf(controller);
      try {
        for (const route of own) {
          for (const method of methodsOf(route)) {
            for (const name of CALLER_NAMES) {
              const caller = CALLERS[name];
              const res = await request(app.getHttpServer())
                [verbOf(method)](pathOf(route))
                .set(headersOf(caller))
                .send({});
              const guards = res.headers[GUARDS_ADMITTED] === '1';
              const seen = guards
                ? JSON.parse(Buffer.from(res.headers[SEEN_AS], 'base64').toString('utf8'))
                : await requestOf(caller);
              if (guards && seen.handler !== route.handler) {
                strays.push(`${route.key} was answered by ${controller.name}.${seen.handler}`);
              }
              if (!guards && ![401, 403].includes(res.status)) {
                strays.push(`${route.key} as ${name}: ${res.status}, neither admitted nor refused`);
              }
              const verdict = evaluate(route.policy!, principalOf(seen, AUDIENCES), method);
              answers.push({
                route,
                method,
                caller: name,
                guards,
                policy: verdict.allowed ? true : verdict.reason,
                seen: guards ? seen : undefined,
              });
            }
          }
        }
      } finally {
        await app.close();
      }
    }
  }, 600_000);

  const of_ = (list: RouteRecord[]) => {
    const keys = new Set(list.map((route) => route.key));
    return answers.filter((answer) => keys.has(answer.route.key));
  };
  const line = (answer: Answer) =>
    `${answer.method} ${answer.route.path} [${answer.route.guards.join(', ')}] ` +
    `${describePolicy(answer.route.policy!)} · ${answer.caller}: guards ` +
    `${answer.guards ? 'admit' : 'refuse'}, policy ${answer.policy === true ? 'admits' : answer.policy}`;

  it('every request was answered by the handler it was meant for, admitted or refused', () => {
    expect([...new Set(strays)]).toEqual([]);
  });

  it('asks every declared route as every kind of caller', () => {
    expect(enforced.length).toBeGreaterThan(200);
    expect(CALLER_NAMES.length).toBeGreaterThan(25);
    expect(answers.length).toBeGreaterThanOrEqual(
      routes.filter((route) => route.policy).length * CALLER_NAMES.length,
    );
    // The strategy takes every token the callers above carry: a refusal seen
    // below is a guard's, not a token the test failed to make.
    const accepted = acceptedAudiences(config)!;
    for (const [name, claims] of Object.entries(TOKENS)) {
      expect([name, accepted.includes(String(claims.aud))]).toEqual([name, true]);
    }
  });

  it('admits nobody the policy does not name, on every route that is not a target', () => {
    const wider = of_(enforced)
      .filter((answer) => answer.guards && answer.policy !== true && !heldByTheMode(answer))
      .map(line);
    expect(wider).toEqual([]);
  });

  it('refuses nobody the policy names, except where a guard is narrower by design', () => {
    const narrower = of_(enforced)
      .filter((answer) => !answer.guards && answer.policy === true)
      .filter((answer) => !narrowerByDesign(answer))
      .map(line);
    expect(narrower).toEqual([]);
  });

  /**
   * The same, group by group, as the table an operator would read: who gets
   * in. A group whose table changes shows here by name.
   */
  const groups = [...new Set(enforced.map((route) => groupOf(route.path)))].sort();

  it.each(groups)('%s: the callers the guards admit are the callers the policy names', (group) => {
    const own = of_(enforced.filter((route) => groupOf(route.path) === group));
    expect(own.length).toBeGreaterThan(0);
    const differing = own
      .filter((answer) => answer.guards !== (answer.policy === true))
      .filter((answer) => !heldByTheMode(answer))
      .filter((answer) => answer.guards || !narrowerByDesign(answer))
      .map(line);
    expect(differing).toEqual([]);
  });

  it('a target policy is one the guards do not hold: each admits a caller it does not name', () => {
    const targets = routes.filter((route) => route.policy && route.enforced === false);
    const held = targets
      .filter(
        (route) =>
          !of_([route]).some(
            (answer) => answer.guards && answer.policy !== true && !heldByTheMode(answer),
          ),
      )
      .map((route) => `${route.key}: the guards hold this policy, drop { enforced: false }`);
    expect(held).toEqual([]);
  });

  describe('whose token it is: held by the mode on every route', () => {
    const concerned = () => answers.filter(heldByTheMode);

    it('concerns only a client acting as itself and an agent on its own identity', () => {
      expect(concerned().length).toBeGreaterThan(100);
      expect([...new Set(concerned().map((answer) => answer.caller))].sort()).toEqual(
        [...SUBJECT_CALLERS].sort(),
      );
    });

    it('never reaches an operator route: the guards refuse the claim on such a token', () => {
      const operatorOnly = routes.filter(
        (route) => route.policy?.every((door) => door.door === 'operator') ?? false,
      );
      expect(operatorOnly.length).toBeGreaterThan(50);
      const admitted = of_(operatorOnly)
        .filter((answer) => SUBJECT_CALLERS.includes(answer.caller) && answer.guards)
        .map(line);
      expect(admitted).toEqual([]);
    });

    it('observe: every such request goes through and is counted', async () => {
      const { interceptor, record, ready } = comparison('observe');
      await ready;
      for (const answer of concerned()) {
        record.mockClear();
        expect([line(answer), await outcome(interceptor, answer)]).toEqual([
          line(answer),
          { handled: true },
        ]);
        expect(record).toHaveBeenCalledWith(
          expect.objectContaining({ route: answer.route.key, reason: answer.policy }),
        );
      }
    });

    it('enforce: every such request is refused', async () => {
      const { interceptor, ready } = comparison('enforce');
      await ready;
      for (const answer of concerned()) {
        expect([line(answer), await outcome(interceptor, answer)]).toEqual([
          line(answer),
          expect.objectContaining({
            status: 403,
            error: ACCESS_POLICY_DENIED,
            reason: answer.policy,
          }),
        ]);
      }
    });

    it('enforce: a person, and a product with its key, are admitted as before', async () => {
      const { interceptor, record, ready } = comparison('enforce');
      await ready;
      const theirs = of_(enforced).filter(
        (answer) => ['person', 'serviceKey'].includes(answer.caller) && answer.guards,
      );
      expect(theirs.length).toBeGreaterThan(100);
      for (const answer of theirs) {
        expect([line(answer), await outcome(interceptor, answer)]).toEqual([
          line(answer),
          { handled: true },
        ]);
      }
      expect(record).not.toHaveBeenCalled();
    });
  });

  /**
   * What is still a target is held by the comparison in src/access, under the
   * mode of the route's group: the guards admit the caller, and the mode
   * decides. `observe` lets the request through and counts it; `enforce`
   * refuses it. This is the list an operator reads before switching a group.
   */
  const TARGETS: Array<[route: string, caller: string, reason: string]> = [
    ['POST /v1/affiliates', 'personUnverified', 'email_not_verified'],
    ['POST /v1/affiliates/me/withdraw', 'personUnverified', 'email_not_verified'],
    ['POST /v1/subscriptions/trial', 'personUnverified', 'email_not_verified'],
    ['POST /v1/orders/me/claim-guest-purchases', 'personUnverified', 'email_not_verified'],
    ['GET /v1/subscriptions/user/:userId', 'person', 'service_credential_required'],
    ['GET /v1/credits/:userId', 'person', 'service_credential_required'],
    ['GET /v1/entitlements/:userId', 'person', 'service_credential_required'],
    ['GET /v1/recommendations/:userId', 'person', 'service_credential_required'],
    ['ALL /mcp/s/:slug', 'person', 'audience_mismatch'],
  ];

  it('the targets are these nine routes and no other', () => {
    const targets = routes.filter((route) => route.policy && route.enforced === false);
    expect(targets.map((route) => route.key).sort()).toEqual(TARGETS.map(([key]) => key).sort());
  });

  describe.each(TARGETS)('target %s, asked as %s', (key, caller, reason) => {
    const answer = () =>
      answers.find((a) => a.route.key === key && a.caller === caller && a.guards)!;

    it('the guards admit the caller and the policy does not name it', () => {
      expect(answer()).toMatchObject({ guards: true, policy: reason });
    });

    it('observe: the request goes through and is counted as a would-deny', async () => {
      const { interceptor, record, ready } = comparison('observe');
      await ready;
      expect(await outcome(interceptor, answer())).toEqual({ handled: true });
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({ route: key, mode: 'observe', reason, enforced: false }),
      );
    });

    it('enforce, for this group alone: the request is refused', async () => {
      const group = groupOf(answer().route.path);
      const { interceptor, ready } = comparison('observe', { [group]: 'enforce' });
      await ready;
      expect(await outcome(interceptor, answer())).toMatchObject({
        status: 403,
        error: ACCESS_POLICY_DENIED,
        reason,
      });
    });

    it('off: the request goes through and nothing is counted', async () => {
      const { interceptor, record, ready } = comparison('off');
      await ready;
      expect(await outcome(interceptor, answer())).toEqual({ handled: true });
      expect(record).not.toHaveBeenCalled();
    });
  });
});
