import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readFileSync, readdirSync } from 'fs';
import { join, relative } from 'path';
import { lastValueFrom, of } from 'rxjs';
import { AppModule } from '../src/app.module';
import { AccessObservationsService } from '../src/access/access-observations.service';
import { AccessPolicyInterceptor } from '../src/access/access-policy.interceptor';
import {
  AccessSettingsService,
  type AccessPolicyMode,
} from '../src/access/access-settings.service';
import { AccessStore } from '../src/access/access-store';
import { evaluate } from '../src/access/evaluate';
import { audienceMap, principalOf } from '../src/access/principal';
import { JwtStrategy, type JwtPayload } from '../src/auth/strategies/jwt.strategy';
import { AgentTokenGuard } from '../src/wallet/agent-token.guard';
import { SelfAgentGuard } from '../src/wallet/self-agent.guard';
import { REQUESTS, REQUEST_KINDS } from './support/access-principals';
import { routesOf, type RouteRecord } from './support/route-inventory';

/**
 * The wallet's two token doors as declared, beside the guards that stand on
 * them today.
 *
 * Each case is a set of token claims. The real strategy turns them into the
 * request's user, the real guard decides (only the signature step, which has
 * no token to check here, is replaced), and the declared policy is asked the
 * same question about the same user.
 *
 * What has to hold: a caller the guard admits is one the policy admits, so
 * the comparison counts nobody the guard is right to let in, and refusing by
 * the policy would refuse nobody who gets in today. And the classifier's
 * reading of the wallet grant reaches nothing but that comparison: no guard,
 * strategy or handler reads it.
 */
const BASE = 'https://billing.test';
const ISSUER = 'https://auth.test';
const env: Record<string, string> = {
  FRONTEND_URL: BASE,
  JWT_AUDIENCE: 'inite-billing,atlas',
  JWT_ISSUER: ISSUER,
  JWT_SECRET: 'test-secret',
  NODE_ENV: 'test',
};
const config = { get: (key: string) => env[key] } as unknown as ConfigService;
const AUDIENCES = audienceMap(config);

const WALLET_MCP = `${BASE}/mcp/wallet`;
const AGENT_WALLET = `${BASE}/v1/agent-wallet`;
const PERSON = 'did:key:z6MkpersonAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const AGENT_ID = 'dcr_0123456789abcdef0123456789abcdef';
/** An agent registered on its own with this deployment's issuer. */
const OWN_AGENT = `did:web:auth.test:agents:${AGENT_ID}`;
/** A did:web that is not an agent of this issuer. */
const FOREIGN_AGENT = `did:web:elsewhere.test:agents:${AGENT_ID}`;
const act = { sub: OWN_AGENT, client_id: AGENT_ID };
const detail = {
  type: 'inite_wallet',
  limits: { per_payment: '5', daily: '10', monthly: '20' },
};

interface Case {
  name: string;
  claims: JwtPayload;
  /** What the guard answers today: admitted, or the status of its refusal. */
  guard: 'admits' | 401 | 403;
  /** What the declared policy says of the same caller. */
  policy: true | string;
}

const WALLET_MCP_CASES: Case[] = [
  {
    name: 'an agent for a person, the grant as the scope',
    claims: { sub: PERSON, act, aud: WALLET_MCP, scope: 'wallet:pay' },
    guard: 'admits',
    policy: true,
  },
  {
    name: 'an agent for a person, the grant as an authorization detail only',
    claims: { sub: PERSON, act, aud: WALLET_MCP, authorization_details: [detail] },
    guard: 'admits',
    policy: true,
  },
  {
    name: 'an agent for a person, the grant in both spellings',
    claims: {
      sub: PERSON,
      act,
      aud: WALLET_MCP,
      scope: 'openid wallet:pay',
      authorization_details: [detail],
    },
    guard: 'admits',
    policy: true,
  },
  {
    name: 'an agent for a person without the grant',
    claims: { sub: PERSON, act, aud: WALLET_MCP, scope: 'billing:account' },
    guard: 403,
    policy: 'scope_missing',
  },
  {
    name: 'an agent for a person with a detail of another type',
    claims: {
      sub: PERSON,
      act,
      aud: WALLET_MCP,
      authorization_details: [{ type: 'something_else' }],
    },
    guard: 403,
    policy: 'scope_missing',
  },
  {
    name: 'an agent on its own identity, no grant',
    claims: { sub: OWN_AGENT, aud: WALLET_MCP },
    guard: 'admits',
    policy: true,
  },
  {
    name: 'the person themselves',
    claims: { sub: PERSON, aud: WALLET_MCP, scope: 'wallet:pay' },
    guard: 403,
    policy: 'subject_not_admitted',
  },
  {
    name: 'a granted agent whose token is for the billing MCP',
    claims: { sub: PERSON, act, aud: `${BASE}/mcp`, scope: 'wallet:pay' },
    guard: 401,
    policy: 'audience_mismatch',
  },
  {
    name: 'a granted agent whose token is for a first-party app',
    claims: { sub: PERSON, act, aud: 'inite-billing', scope: 'wallet:pay' },
    guard: 401,
    policy: 'audience_mismatch',
  },
  {
    name: 'a granted agent of a demo session',
    claims: { sub: PERSON, act, aud: WALLET_MCP, scope: 'wallet:pay', demo: true },
    guard: 403,
    policy: 'demo_session',
  },
];

const AGENT_WALLET_CASES: Case[] = [
  {
    name: 'an agent on its own identity',
    claims: { sub: OWN_AGENT, aud: AGENT_WALLET },
    guard: 'admits',
    policy: true,
  },
  {
    name: 'an agent for a person',
    claims: { sub: PERSON, act, aud: AGENT_WALLET, scope: 'wallet:pay' },
    guard: 403,
    policy: 'acts_for_person',
  },
  {
    name: 'a person',
    claims: { sub: PERSON, aud: AGENT_WALLET },
    guard: 403,
    policy: 'subject_not_admitted',
  },
  {
    name: 'an agent on its own identity whose token is for the wallet MCP',
    claims: { sub: OWN_AGENT, aud: WALLET_MCP },
    guard: 401,
    policy: 'audience_mismatch',
  },
  {
    name: 'an agent on its own identity, a demo token',
    claims: { sub: OWN_AGENT, aud: AGENT_WALLET, demo: true },
    guard: 403,
    policy: 'demo_session',
  },
];

/**
 * Where the declaration and the guard differ today. In each the guard is the
 * narrower of the two, so the comparison never sees the caller: the policy
 * names every did:web without `act` as an agent, the guards only one this
 * deployment's issuer registered.
 */
const FOREIGN_AGENT_CASES: Array<Case & { route: string }> = [
  {
    route: 'ALL /mcp/wallet',
    name: 'a did:web of another host at the wallet MCP',
    claims: { sub: FOREIGN_AGENT, aud: WALLET_MCP },
    guard: 403,
    policy: true,
  },
  {
    route: 'GET /v1/agent-wallet',
    name: 'a did:web of another host at the agent wallet',
    claims: { sub: FOREIGN_AGENT, aud: AGENT_WALLET },
    guard: 403,
    policy: true,
  },
];

/**
 * And where the guard is the wider one. A token that names two of billing's
 * own resources is classified by one of them (the billing MCP before the
 * wallet MCP, the wallet MCP before the agent wallet), while each guard only
 * asks that its own resource is among them. Such a token is counted today
 * and would be refused in enforce. A grant at INITE Auth is for one resource,
 * so these are not shapes it is known to issue.
 */
const SEVERAL_RESOURCES_CASES: Array<Case & { route: string }> = [
  {
    route: 'ALL /mcp/wallet',
    name: 'a granted agent whose token names the billing MCP and the wallet MCP',
    claims: { sub: PERSON, act, aud: [`${BASE}/mcp`, WALLET_MCP], scope: 'wallet:pay' },
    guard: 'admits',
    policy: 'audience_mismatch',
  },
  {
    route: 'GET /v1/agent-wallet',
    name: 'an agent on its own whose token names the wallet MCP and the agent wallet',
    claims: { sub: OWN_AGENT, aud: [WALLET_MCP, AGENT_WALLET] },
    guard: 'admits',
    policy: 'audience_mismatch',
  },
];

const routes = routesOf(AppModule);
const routeOf = (key: string): RouteRecord => {
  const route = routes.find((r) => r.key === key);
  if (!route) throw new Error(`No such route: ${key}`);
  return route;
};

const strategy = new JwtStrategy(config);
const userOf = (claims: JwtPayload) => strategy.validate(claims);

const httpContext = (route: RouteRecord, req: object): ExecutionContext =>
  ({
    getType: () => 'http',
    getHandler: () => route.handlerRef,
    getClass: () => route.controllerClass,
    switchToHttp: () => ({
      getRequest: () => req,
      getResponse: () => ({ setHeader: () => undefined }),
    }),
  }) as unknown as ExecutionContext;

type Guard = AgentTokenGuard | SelfAgentGuard;

/** The guard's own answer for a user the strategy already verified. */
async function guardAnswer(guard: Guard, route: RouteRecord, user: object) {
  try {
    await guard.canActivate(httpContext(route, { method: 'POST', user }));
    return 'admits' as const;
  } catch (error: any) {
    return error.getStatus() as number;
  }
}

function policyAnswer(route: RouteRecord, user: object) {
  const verdict = evaluate(route.policy!, principalOf({ user }, AUDIENCES), 'POST');
  return verdict.allowed ? true : verdict.reason;
}

const HANDLED = { handled: true };

function interceptorIn(mode: AccessPolicyMode) {
  const store = new AccessStore({ client: null } as any);
  const observations = new AccessObservationsService(store);
  jest.spyOn((observations as any).logger, 'warn').mockImplementation();
  const interceptor = new AccessPolicyInterceptor(
    new AccessSettingsService(store),
    observations,
    config,
  );
  const ready = store.set('access-policy:settings', JSON.stringify({ mode, groups: {} }));
  return { interceptor, ready };
}

async function outcome(interceptor: AccessPolicyInterceptor, route: RouteRecord, req: object) {
  try {
    return await lastValueFrom(
      await interceptor.intercept(httpContext(route, req), { handle: () => of(HANDLED) }),
    );
  } catch (error: any) {
    return { status: error.getStatus?.(), ...error.getResponse?.() };
  }
}

describe('the wallet doors: the declaration beside the guard', () => {
  beforeAll(() => {
    // The signature and `iss`/`aud` pin are passport's step; the cases start
    // from claims it has verified. Both guards extend the same passport class.
    jest
      .spyOn(Object.getPrototypeOf(AgentTokenGuard.prototype), 'canActivate')
      .mockResolvedValue(true);
  });

  afterAll(() => jest.restoreAllMocks());

  const doors: Array<[string, Guard, Case[]]> = [
    ['ALL /mcp/wallet', new AgentTokenGuard(config), WALLET_MCP_CASES],
    ['GET /v1/agent-wallet', new SelfAgentGuard(config), AGENT_WALLET_CASES],
  ];

  describe.each(doors)('%s', (key, guard, cases) => {
    it.each(cases)('$name', async ({ claims, guard: expected, policy }) => {
      const route = routeOf(key);
      const user = await userOf(claims);
      expect(await guardAnswer(guard, route, user)).toBe(expected);
      expect(policyAnswer(route, user)).toBe(policy);
    });

    it('admits by the policy everyone the guard admits', async () => {
      const route = routeOf(key);
      const counted: string[] = [];
      for (const { name, claims } of cases) {
        const user = await userOf(claims);
        const admitted = (await guardAnswer(guard, route, user)) === 'admits';
        if (admitted && policyAnswer(route, user) !== true) counted.push(name);
      }
      expect(counted).toEqual([]);
    });

    it('in enforce refuses nobody the guard admits', async () => {
      const route = routeOf(key);
      const { interceptor, ready } = interceptorIn('enforce');
      await ready;
      for (const { name, claims } of cases) {
        const user = await userOf(claims);
        if ((await guardAnswer(guard, route, user)) !== 'admits') continue;
        expect([name, await outcome(interceptor, route, { method: 'POST', user })]).toEqual([
          name,
          HANDLED,
        ]);
      }
    });
  });

  it('declares the same policy on every agent-wallet route', () => {
    const agentWallet = routes.filter((r) => r.path.startsWith('/v1/agent-wallet'));
    expect(agentWallet).toHaveLength(7);
    for (const route of agentWallet) {
      expect(route.policy).toEqual(routeOf('GET /v1/agent-wallet').policy);
      expect(route.guards).toEqual(['SelfAgentGuard']);
    }
  });

  it.each(FOREIGN_AGENT_CASES)(
    'is wider than the guard only for $name, which the guard refuses first',
    async ({ route: key, claims, guard: expected, policy }) => {
      const route = routeOf(key);
      const guard = doors.find(([door]) => door === key)![1];
      const user = await userOf(claims);
      expect(await guardAnswer(guard, route, user)).toBe(expected);
      expect(policyAnswer(route, user)).toBe(policy);
    },
  );

  it.each(SEVERAL_RESOURCES_CASES)(
    'is narrower than the guard for $name',
    async ({ route: key, claims, guard: expected, policy }) => {
      const route = routeOf(key);
      const guard = doors.find(([door]) => door === key)![1];
      const user = await userOf(claims);
      expect(await guardAnswer(guard, route, user)).toBe(expected);
      expect(policyAnswer(route, user)).toBe(policy);
    },
  );
});

describe('the wallet grant as the classifier reads it', () => {
  const byDetail = () =>
    userOf({ sub: PERSON, act, aud: WALLET_MCP, authorization_details: [detail] });

  it('adds the wallet scope for an authorization detail of the wallet type, and nothing else', async () => {
    expect(principalOf({ user: await byDetail() }, AUDIENCES).scopes).toEqual(['wallet:pay']);
    const both = await userOf({
      sub: PERSON,
      act,
      aud: WALLET_MCP,
      scope: 'openid wallet:pay',
      authorization_details: [detail],
    });
    expect(principalOf({ user: both }, AUDIENCES).scopes).toEqual(['openid', 'wallet:pay']);
    for (const details of [[{ type: 'something_else' }], [null], [], 'inite_wallet', undefined]) {
      const user = { ...(await byDetail()), scopes: ['openid'], authorizationDetails: details };
      expect(principalOf({ user }, AUDIENCES).scopes).toEqual(['openid']);
    }
    // Every other kind of caller keeps exactly the scopes its credential carries.
    for (const kind of REQUEST_KINDS) {
      const user = (REQUESTS[kind] as { user?: { scopes?: string[] } }).user;
      expect([kind, principalOf(REQUESTS[kind], AUDIENCES).scopes]).toEqual([
        kind,
        user?.scopes ?? [],
      ]);
    }
  });

  it('is asked for by one door of one route', () => {
    const asking = routes.filter((r) =>
      r.policy?.some((door) => 'scope' in door && door.scope === 'wallet:pay'),
    );
    expect(asking.map((r) => r.key)).toEqual(['ALL /mcp/wallet']);
  });

  it('is read by the comparison only: no guard, strategy or handler imports the classifier', () => {
    const src = join(__dirname, '..', 'src');
    const files = (function walk(dir: string): string[] {
      return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return walk(path);
        return entry.name.endsWith('.ts') ? [path] : [];
      });
    })(src);
    const importers = files
      .filter((file) => /from\s+'[^']*\/principal'/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(src, file))
      .sort();
    expect(importers).toEqual(['access/access-policy.interceptor.ts', 'access/evaluate.ts']);
  });

  it.each(['off', 'observe'] as const)(
    '%s: a token with the grant as a detail reaches the handler of every declared route',
    async (mode) => {
      const { interceptor, ready } = interceptorIn(mode);
      await ready;
      const user = await byDetail();
      const changed: string[] = [];
      for (const route of routes.filter((r) => r.policy)) {
        const method = route.method === 'ALL' ? 'POST' : route.method;
        if ((await outcome(interceptor, route, { method, user })) !== HANDLED) {
          changed.push(route.key);
        }
      }
      expect(changed).toEqual([]);
    },
  );
});
