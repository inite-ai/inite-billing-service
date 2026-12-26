import 'reflect-metadata';
import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { lastValueFrom, of } from 'rxjs';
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
import { JwtPayload, JwtStrategy } from '../src/auth/strategies/jwt.strategy';
import { actsForSubject, tokenSubjectKind } from '../src/auth/token-subject';
import { McpGatewayResourceGuard } from '../src/mcp/mcp-gateway-resource';
import { McpResourceGuard } from '../src/mcp/mcp-resource';
import { routesOf, type RouteRecord } from './support/route-inventory';

/**
 * Whose token the MCP doors take, and what holds that.
 *
 * `/mcp` and the gateway (`/mcp/s/<slug>`) are declared for a person's token
 * or one an application holds for a person. Their guards check audience and
 * scope. The kind of subject, and on the gateway the audience of a token
 * held for a person, are held by the comparison in src/access under the mode
 * of the group `mcp`: `observe` (the default) lets the request through and
 * counts it, `enforce` refuses it. Nothing here is refused before an
 * operator has read the count.
 */
const BASE = 'https://billing.test';
const env: Record<string, string> = {
  JWT_SECRET: 'test-secret',
  JWT_ISSUER: 'https://auth.test',
  NODE_ENV: 'test',
  FRONTEND_URL: BASE,
  JWT_AUDIENCE: 'inite-billing,atlas',
};
const config = { get: (key: string) => env[key] } as unknown as ConfigService;

const PERSON = 'did:key:z6MkpersonAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const CLIENT = 'dcr_0123456789abcdef0123456789abcdef';
const AGENT = `did:web:auth.test:agents:${CLIENT}`;
const ACT = { sub: AGENT, client_id: CLIENT };
const MCP = { aud: `${BASE}/mcp`, scope: 'billing:account' };

const routes = routesOf(AppModule);
const routeOf = (key: string) => routes.find((route) => route.key === key)!;
const strategy = new JwtStrategy(config);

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

const contextOf = (route: RouteRecord, req: object) =>
  ({
    getType: () => 'http',
    getHandler: () => route.handlerRef,
    getClass: () => route.controllerClass,
    switchToHttp: () => ({ getRequest: () => req }),
  }) as unknown as ExecutionContext;

async function outcome(interceptor: AccessPolicyInterceptor, route: RouteRecord, req: object) {
  try {
    return await lastValueFrom(
      await interceptor.intercept(contextOf(route, req), { handle: () => of({ handled: true }) }),
    );
  } catch (error: any) {
    return { status: error.getStatus?.(), ...error.getResponse?.() };
  }
}

describe('tokenSubjectKind', () => {
  it('tells a person, an agent on its own identity and a client acting as itself', () => {
    expect(tokenSubjectKind(PERSON)).toBe('person');
    expect(tokenSubjectKind('did:inite:person-1')).toBe('person');
    expect(tokenSubjectKind(AGENT)).toBe('agent');
    for (const subject of [CLIENT, 'co_acme', '00000000-0000-4000-8000-000000000001', '', 42]) {
      expect(tokenSubjectKind(subject)).toBe('machine');
    }
    expect(tokenSubjectKind(undefined)).toBe('machine');
  });

  it('reads `act` as somebody acting for the subject', () => {
    expect(actsForSubject({ actor: AGENT })).toBe(true);
    expect(actsForSubject({ actor: '' })).toBe(false);
    expect(actsForSubject({})).toBe(false);
    expect(actsForSubject(undefined)).toBe(false);
  });
});

/** [what, route, the guard's params, claims, the reason counted] */
const CASES: Array<[string, string, Record<string, string>, JwtPayload, string]> = [
  [
    'a client acting as itself on /mcp',
    'ALL /mcp',
    {},
    { sub: CLIENT, ...MCP },
    'subject_not_admitted',
  ],
  [
    'an agent on its own identity on /mcp',
    'ALL /mcp',
    {},
    { sub: AGENT, ...MCP },
    'subject_not_admitted',
  ],
  [
    'a client acting as itself on the gateway',
    'ALL /mcp/s/:slug',
    { slug: 'search' },
    { sub: CLIENT, ...MCP },
    'subject_not_admitted',
  ],
  [
    'a first-party token held for a person, on the gateway',
    'ALL /mcp/s/:slug',
    { slug: 'search' },
    { sub: PERSON, aud: 'atlas', act: ACT },
    'audience_mismatch',
  ],
];

describe.each(CASES)('%s', (_what, key, params, claims, reason) => {
  const route = routeOf(key);
  let req: { method: string; headers: object; params: object; user: any };

  beforeEach(async () => {
    req = { method: 'POST', headers: {}, params, user: await strategy.validate(claims) };
  });

  it('passes the route’s guard: audience and scope are what it asks', () => {
    const guard =
      key === 'ALL /mcp' ? new McpResourceGuard(config) : new McpGatewayResourceGuard(config);
    expect(guard.canActivate(contextOf(route, req))).toBe(true);
  });

  it('observe: goes through and is counted as a would-deny', async () => {
    const { interceptor, record, ready } = comparison('observe');
    await ready;
    expect(await outcome(interceptor, route, req)).toEqual({ handled: true });
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ route: key, group: 'mcp', mode: 'observe', reason }),
    );
  });

  it('enforce for the group `mcp`: refused', async () => {
    const { interceptor, ready } = comparison('observe', { mcp: 'enforce' });
    await ready;
    expect(await outcome(interceptor, route, req)).toMatchObject({
      status: 403,
      error: ACCESS_POLICY_DENIED,
      reason,
    });
  });

  it('off: goes through and nothing is counted', async () => {
    const { interceptor, record, ready } = comparison('off');
    await ready;
    expect(await outcome(interceptor, route, req)).toEqual({ handled: true });
    expect(record).not.toHaveBeenCalled();
  });
});

describe('who the MCP doors are for is admitted in every mode', () => {
  it.each([
    ['a person’s own token for /mcp', 'ALL /mcp', { sub: PERSON, ...MCP }],
    ['a connected application’s token for /mcp', 'ALL /mcp', { sub: PERSON, ...MCP, act: ACT }],
    ['the same token on the gateway', 'ALL /mcp/s/:slug', { sub: PERSON, ...MCP, act: ACT }],
    [
      'a token issued for the gateway slug',
      'ALL /mcp/s/:slug',
      { sub: PERSON, aud: `${BASE}/mcp/s/search`, act: ACT },
    ],
  ] as Array<[string, string, JwtPayload]>)('%s', async (_what, key, claims) => {
    const route = routeOf(key);
    const req = {
      method: 'POST',
      headers: {},
      params: { slug: 'search' },
      user: await strategy.validate(claims),
    };
    const { interceptor, record, ready } = comparison('enforce');
    await ready;
    expect(await outcome(interceptor, route, req)).toEqual({ handled: true });
    expect(record).not.toHaveBeenCalled();
  });
});
