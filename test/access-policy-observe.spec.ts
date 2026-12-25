import {
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  INestApplication,
  Injectable,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_INTERCEPTOR, DiscoveryModule } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { lastValueFrom, of } from 'rxjs';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { AccessAdminController } from '../src/access/access-admin.controller';
import { AccessObservationsService } from '../src/access/access-observations.service';
import {
  ACCESS_POLICY_DENIED,
  ACCESS_POLICY_UNAVAILABLE,
  AccessPolicyInterceptor,
} from '../src/access/access-policy.interceptor';
import * as evaluation from '../src/access/evaluate';
import * as principals from '../src/access/principal';
import {
  AccessSettingsService,
  parseSettings,
  type AccessPolicyMode,
} from '../src/access/access-settings.service';
import { AccessStore } from '../src/access/access-store';
import { RedisService } from '../src/common/redis/redis.service';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { RolesGuard } from '../src/auth/guards/roles.guard';
import { Access, Machine, Session, isAgentCallable } from '../src/common/access-policy';
import { BASE, FIRST_PARTY, REQUESTS, REQUEST_KINDS } from './support/access-principals';
import { routesOf, type RouteRecord } from './support/route-inventory';

/**
 * The declared policy at work.
 *
 * - In `observe`, the default, no request ends differently from how it ends
 *   with the comparison switched off: same status, same body. The only trace
 *   is the record of what the policy would have refused.
 * - In `enforce`, the routes that move money or change a plan refuse a token
 *   held by an application or agent the person connected, a token issued for
 *   the MCP endpoint, and a machine client's own token.
 *
 * No database and no Redis: without REDIS_URL the setting and the counters
 * live in the process.
 */
const env: Record<string, string> = { FRONTEND_URL: BASE, JWT_AUDIENCE: `${FIRST_PARTY},atlas` };
const configService = { get: (key: string) => env[key] } as unknown as ConfigService;

function build(mode: AccessPolicyMode, groups: Record<string, AccessPolicyMode> = {}) {
  const store = new AccessStore({ client: null } as any);
  const settings = new AccessSettingsService(store);
  const observations = new AccessObservationsService(store);
  jest.spyOn((observations as any).logger, 'warn').mockImplementation();
  const interceptor = new AccessPolicyInterceptor(settings, observations, configService);
  const ready = store.set('access-policy:settings', JSON.stringify({ mode, groups }));
  return { store, settings, observations, interceptor, ready };
}

const contextFor = (route: RouteRecord, req: object): ExecutionContext =>
  ({
    getType: () => 'http',
    getHandler: () => route.handlerRef,
    getClass: () => route.controllerClass,
    switchToHttp: () => ({ getRequest: () => req }),
  }) as unknown as ExecutionContext;

/** What the handler would answer; the interceptor must hand exactly this back. */
const HANDLED = { handled: true };
const next = { handle: () => of(HANDLED) };

async function outcome(
  interceptor: AccessPolicyInterceptor,
  route: RouteRecord,
  req: object,
): Promise<unknown> {
  try {
    return await lastValueFrom(await interceptor.intercept(contextFor(route, req), next));
  } catch (error: any) {
    return { status: error.getStatus?.(), ...error.getResponse?.() };
  }
}

const routes = routesOf(AppModule);
const routeOf = (key: string) => {
  const route = routes.find((r) => r.key === key);
  if (!route) throw new Error(`No such route: ${key}`);
  return route;
};
const methodOf = (route: RouteRecord) => (route.method === 'ALL' ? 'POST' : route.method);

/** The routes that move money or change a plan and take a person's token today. */
const MONEY_AND_PLAN_ROUTES = [
  'POST /v1/checkout/sessions',
  'POST /v1/checkout/sessions/:id/pay',
  'POST /v1/checkout/sessions/:id/refresh',
  'POST /v1/credits/consume',
  'POST /v1/subscriptions/cancel',
  'POST /v1/subscriptions/resume',
  'POST /v1/subscriptions/trial',
  'POST /v1/subscriptions/:id/change',
  'POST /v1/affiliates/me/withdraw',
  'POST /v1/assistant/actions/:id/confirm',
  'POST /v1/orders/me/claim-guest-purchases',
];

describe('access policy, observe mode: every declared route, every kind of caller', () => {
  const declared = routes.filter((r) => r.policy);

  it('has routes to check', () => {
    expect(declared.length).toBeGreaterThan(200);
  });

  it.each(['off', 'observe'] as const)('%s: hands every request to its handler', async (mode) => {
    const { interceptor, ready } = build(mode);
    await ready;
    const changed: string[] = [];
    for (const route of declared) {
      for (const kind of REQUEST_KINDS) {
        const result = await outcome(interceptor, route, {
          method: methodOf(route),
          ...REQUESTS[kind],
        });
        if (result !== HANDLED) changed.push(`${route.key} as ${kind}`);
      }
    }
    expect(changed).toEqual([]);
  });

  it('observe is the mode when nothing is stored, or what is stored cannot be read', async () => {
    expect(parseSettings(null).mode).toBe('observe');
    expect(parseSettings('{not json').mode).toBe('observe');
    expect(parseSettings('"enforce"').mode).toBe('observe');
    expect(
      parseSettings('{"mode":"deny-all","groups":{"checkout":"enforce","Bad Group":"off"}}'),
    ).toEqual({
      mode: 'observe',
      groups: { checkout: 'enforce' },
      updatedAt: null,
    });
    const store = { get: jest.fn().mockRejectedValue(new Error('down')) } as unknown as AccessStore;
    const settings = new AccessSettingsService(store);
    expect(await settings.modeFor('checkout')).toBe('observe');
    // A store that is down is not asked again on the next request.
    expect(await settings.modeFor('checkout')).toBe('observe');
    expect((store.get as jest.Mock).mock.calls.length).toBe(1);
  });

  it('records what it would have refused, and nothing that names the caller', async () => {
    const { interceptor, observations, ready } = build('observe');
    await ready;
    const lines: string[] = [];
    const warn = jest
      .spyOn((observations as any).logger, 'warn')
      .mockImplementation((line: any) => void lines.push(String(line)));
    const route = routeOf('POST /v1/subscriptions/cancel');
    for (let i = 0; i < 3; i += 1) {
      await outcome(interceptor, route, { method: 'POST', ...REQUESTS.thirdPartyApp });
    }
    await outcome(interceptor, route, { method: 'POST', ...REQUESTS.person });
    await new Promise((resolve) => setImmediate(resolve));

    // One line for three identical refusals inside a minute; the counter has all three.
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual({
      event: 'access.would_deny',
      mode: 'observe',
      route: 'POST /v1/subscriptions/cancel',
      group: 'subscriptions',
      policy: 'session',
      policy_enforced_by_guards: false,
      principal: 'agent-for-person',
      audience: 'mcp',
      client_id: 'dcr_0123456789abcdef0123456789abcdef',
      act: true,
      email_verified: true,
      reason: 'acts_for_person',
    });
    expect(lines[0]).not.toMatch(/did:|@|example\.test/);
    expect(await observations.wouldDeny(7)).toEqual([
      {
        route: 'POST /v1/subscriptions/cancel',
        principal: 'agent-for-person',
        client: 'dcr_0123456789abcdef0123456789abcdef',
        reason: 'acts_for_person',
        count: 3,
        lastSeen: new Date().toISOString().slice(0, 10),
      },
    ]);
    warn.mockRestore();
  });

  it('a failure to record never reaches the request', async () => {
    const { interceptor, observations, store, ready } = build('observe');
    await ready;
    jest.spyOn((observations as any).logger, 'warn').mockImplementation(() => {
      throw new Error('log sink is gone');
    });
    jest.spyOn(store, 'increment').mockRejectedValue(new Error('store is gone'));
    const route = routeOf('POST /v1/credits/consume');
    expect(await outcome(interceptor, route, { method: 'POST', ...REQUESTS.machine })).toBe(
      HANDLED,
    );
  });

  it('leaves a route with no declared policy alone in every mode', async () => {
    const undeclared = routes.find((r) => !r.policy);
    if (!undeclared) return;
    const { interceptor, ready } = build('enforce');
    await ready;
    expect(await outcome(interceptor, undeclared, { method: undeclared.method })).toBe(HANDLED);
  });

  it('looks at nothing outside HTTP', async () => {
    const { interceptor } = build('enforce');
    const context = { getType: () => 'rpc' } as unknown as ExecutionContext;
    expect(await lastValueFrom(await interceptor.intercept(context, next))).toBe(HANDLED);
  });
});

describe('access policy, enforce mode: the routes that move money or change a plan', () => {
  const refused = ['thirdPartyApp', 'walletAgent', 'mcpPerson', 'machine', 'selfAgent'] as const;

  it('names eleven routes, none of them callable by an agent', () => {
    expect(MONEY_AND_PLAN_ROUTES).toHaveLength(11);
    for (const key of MONEY_AND_PLAN_ROUTES) {
      const route = routeOf(key);
      expect(route.policy).toBeDefined();
      expect(isAgentCallable(route.policy!)).toBe(false);
    }
  });

  describe.each(MONEY_AND_PLAN_ROUTES)('%s', (key) => {
    it.each(refused)('refuses %s with 403 access_policy_denied', async (kind) => {
      const { interceptor, ready } = build('enforce');
      await ready;
      const result: any = await outcome(interceptor, routeOf(key), {
        method: 'POST',
        ...REQUESTS[kind],
      });
      expect(result).toMatchObject({
        status: 403,
        statusCode: 403,
        error: ACCESS_POLICY_DENIED,
      });
      expect(typeof result.reason).toBe('string');
    });

    it('lets the same callers through in observe, and when only another group is enforced', async () => {
      for (const { interceptor, ready } of [
        build('observe'),
        build('observe', { wallet: 'enforce' }),
      ]) {
        await ready;
        for (const kind of refused) {
          expect(
            await outcome(interceptor, routeOf(key), { method: 'POST', ...REQUESTS[kind] }),
          ).toBe(HANDLED);
        }
      }
    });
  });

  it('admits who each of them is for', async () => {
    const { interceptor, ready } = build('enforce');
    await ready;
    const admitted = async (key: string, kind: keyof typeof REQUESTS) =>
      (await outcome(interceptor, routeOf(key), { method: 'POST', ...REQUESTS[kind] })) === HANDLED;
    const table: Record<string, Array<keyof typeof REQUESTS>> = {
      'POST /v1/checkout/sessions': ['person', 'personUnverified', 'operator', 'serviceKey'],
      'POST /v1/checkout/sessions/:id/pay': [
        'person',
        'personUnverified',
        'operator',
        'link',
        'anonymous',
      ],
      'POST /v1/checkout/sessions/:id/refresh': [
        'person',
        'personUnverified',
        'operator',
        'link',
        'anonymous',
      ],
      'POST /v1/credits/consume': ['serviceKey'],
      'POST /v1/subscriptions/cancel': ['person', 'personUnverified', 'operator'],
      'POST /v1/subscriptions/resume': ['person', 'personUnverified', 'operator'],
      'POST /v1/subscriptions/trial': ['person', 'operator', 'serviceKey'],
      'POST /v1/subscriptions/:id/change': ['person', 'personUnverified', 'operator', 'serviceKey'],
      'POST /v1/affiliates/me/withdraw': ['person', 'operator'],
      'POST /v1/assistant/actions/:id/confirm': ['person', 'personUnverified', 'operator'],
      'POST /v1/orders/me/claim-guest-purchases': ['person', 'operator'],
    };
    for (const key of MONEY_AND_PLAN_ROUTES) {
      const passing: string[] = [];
      for (const kind of REQUEST_KINDS) if (await admitted(key, kind)) passing.push(kind);
      expect({ key, passing: passing.sort() }).toEqual({ key, passing: [...table[key]].sort() });
    }
  });

  it('enforces one group and observes the rest', async () => {
    const { interceptor, ready } = build('observe', { subscriptions: 'enforce' });
    await ready;
    const as = { method: 'POST', ...REQUESTS.thirdPartyApp };
    expect(await outcome(interceptor, routeOf('POST /v1/subscriptions/cancel'), as)).toMatchObject({
      status: 403,
      error: ACCESS_POLICY_DENIED,
      reason: 'acts_for_person',
    });
    expect(await outcome(interceptor, routeOf('POST /v1/checkout/sessions'), as)).toBe(HANDLED);
  });
});

/**
 * The comparison is not allowed to be the reason a request fails. Each step
 * is made to throw in turn.
 */
describe('access policy: a failure inside the comparison', () => {
  const route = () => routeOf('POST /v1/subscriptions/cancel');
  const publicRoute = () => routeOf('POST /v1/checkout/sessions/:id/pay');
  const asApp = { method: 'POST', ...REQUESTS.thirdPartyApp };
  const SECRET = 'eyJhbGciOi.secret-token-content';

  function failing(mode: AccessPolicyMode) {
    const built = build(mode);
    const lines: string[] = [];
    jest
      .spyOn((built.interceptor as any).logger, 'error')
      .mockImplementation((line: any) => void lines.push(String(line)));
    return { ...built, lines };
  }

  afterEach(() => jest.restoreAllMocks());

  it.each(['evaluate', 'principalOf'] as const)(
    'observe: %s throwing leaves the answer as it was, and says so once a minute',
    async (step) => {
      const { interceptor, ready, lines } = failing('observe');
      await ready;
      const before = await outcome(interceptor, route(), { method: 'POST', ...REQUESTS.person });
      if (step === 'evaluate') {
        jest.spyOn(evaluation, 'evaluate').mockImplementation(() => {
          throw new TypeError(`cannot read ${SECRET}`);
        });
      } else {
        jest.spyOn(principals, 'principalOf').mockImplementation(() => {
          throw new RangeError(`bad ${SECRET}`);
        });
      }
      for (const kind of REQUEST_KINDS) {
        expect(await outcome(interceptor, route(), { method: 'POST', ...REQUESTS[kind] })).toBe(
          before,
        );
      }
      expect(before).toBe(HANDLED);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0])).toEqual({
        event: 'access.policy_error',
        route: 'POST /v1/subscriptions/cancel',
        step: 'evaluate',
        error_class: step === 'evaluate' ? 'TypeError' : 'RangeError',
      });
      expect(lines[0]).not.toContain('secret');

      // A minute later the same failure is said again; another route has its own line.
      const now = Date.now();
      jest.spyOn(Date, 'now').mockReturnValue(now + 61_000);
      await outcome(interceptor, route(), asApp);
      await outcome(interceptor, routeOf('POST /v1/subscriptions/resume'), asApp);
      expect(lines).toHaveLength(3);
    },
  );

  it('observe: the mode, the record and the error log all failing still hands the request on', async () => {
    const { interceptor, settings, observations, ready } = failing('observe');
    await ready;
    jest.spyOn(settings, 'modeFor').mockRejectedValue(new Error('mode'));
    jest.spyOn(observations, 'record').mockImplementation(() => {
      throw new Error('record');
    });
    (interceptor as any).logger.error.mockImplementation(() => {
      throw new Error('log');
    });
    expect(await outcome(interceptor, route(), asApp)).toBe(HANDLED);
    jest.spyOn(evaluation, 'evaluate').mockImplementation(() => {
      throw new Error('evaluate');
    });
    expect(await outcome(interceptor, route(), asApp)).toBe(HANDLED);
  });

  it('a declaration that cannot be read is treated as none', async () => {
    const { interceptor, ready, lines } = failing('enforce');
    await ready;
    jest.spyOn(interceptor as any, 'routeOf').mockImplementation(() => {
      throw new Error('metadata');
    });
    expect(await outcome(interceptor, route(), asApp)).toBe(HANDLED);
    expect(JSON.parse(lines[0])).toMatchObject({ event: 'access.policy_error', step: 'route' });
  });

  it('enforce: a failure to evaluate fails closed with 503, for every caller', async () => {
    const { interceptor, ready, lines } = failing('enforce');
    await ready;
    jest.spyOn(evaluation, 'evaluate').mockImplementation(() => {
      throw new Error(SECRET);
    });
    for (const kind of ['person', 'thirdPartyApp', 'serviceKey'] as const) {
      expect(
        await outcome(interceptor, route(), { method: 'POST', ...REQUESTS[kind] }),
      ).toMatchObject({ status: 503, statusCode: 503, error: ACCESS_POLICY_UNAVAILABLE });
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('secret');
  });

  it('enforce: a route with a public door continues when the evaluation fails', async () => {
    const { interceptor, ready } = failing('enforce');
    await ready;
    jest.spyOn(evaluation, 'evaluate').mockImplementation(() => {
      throw new Error('evaluate');
    });
    expect(publicRoute().policy!.some((d) => d.door === 'public')).toBe(true);
    expect(await outcome(interceptor, publicRoute(), { method: 'POST', ...REQUESTS.link })).toBe(
      HANDLED,
    );
    expect(await outcome(interceptor, routeOf('GET /health'), { method: 'GET' })).toBe(HANDLED);
  });

  it('enforce: a refusal stands when it cannot be recorded', async () => {
    const { interceptor, observations, ready } = failing('enforce');
    await ready;
    jest.spyOn(observations, 'record').mockImplementation(() => {
      throw new Error('record');
    });
    expect(await outcome(interceptor, route(), asApp)).toMatchObject({
      status: 403,
      error: ACCESS_POLICY_DENIED,
    });
  });

  it('enforce: with a mode that cannot be told, the default applies', async () => {
    const { interceptor, settings, ready } = failing('enforce');
    await ready;
    jest.spyOn(settings, 'modeFor').mockRejectedValue(new Error('mode'));
    expect(await outcome(interceptor, route(), asApp)).toBe(HANDLED);
  });
});

/** The mode is kept in the process; the store is asked rarely and never waited for. */
describe('access policy mode: the store behind it', () => {
  const stored = (mode: string) => JSON.stringify({ mode, groups: { checkout: 'off' } });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  let clock: number;

  beforeEach(() => {
    clock = 1_800_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
  });
  afterEach(() => jest.restoreAllMocks());

  function withStore(get: jest.Mock) {
    const settings = new AccessSettingsService({ get } as unknown as AccessStore);
    jest.spyOn((settings as any).logger, 'warn').mockImplementation();
    return settings;
  }

  it('reads the store once for many requests, and again only after the copy is stale', async () => {
    const get = jest.fn().mockResolvedValue(stored('enforce'));
    const settings = withStore(get);
    for (let i = 0; i < 500; i += 1) {
      expect(await settings.modeFor('subscriptions')).toBe('enforce');
      expect(await settings.modeFor('checkout')).toBe('off');
    }
    expect(get).toHaveBeenCalledTimes(1);
    clock += 14_000;
    await settings.modeFor('subscriptions');
    expect(get).toHaveBeenCalledTimes(1);
    clock += 2_000;
    for (let i = 0; i < 50; i += 1) await settings.modeFor('subscriptions');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('picks up a change made elsewhere at the next re-read, without making a request wait', async () => {
    let release: (value: string) => void = () => undefined;
    const get = jest
      .fn()
      .mockResolvedValueOnce(stored('observe'))
      .mockImplementationOnce(() => new Promise<string>((resolve) => (release = resolve)));
    const settings = withStore(get);
    expect(await settings.modeFor('subscriptions')).toBe('observe');
    clock += 16_000;
    // The re-read has not answered: the request gets the copy in hand at once.
    expect(await settings.modeFor('subscriptions')).toBe('observe');
    release(stored('enforce'));
    await tick();
    expect(await settings.modeFor('subscriptions')).toBe('enforce');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('store down from the start: observe, asked once per period, not per request', async () => {
    const get = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const settings = withStore(get);
    for (let i = 0; i < 100; i += 1)
      expect(await settings.modeFor('subscriptions')).toBe('observe');
    expect(get).toHaveBeenCalledTimes(1);
    clock += 16_000;
    for (let i = 0; i < 100; i += 1)
      expect(await settings.modeFor('subscriptions')).toBe('observe');
    await tick();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('store hanging at the start: the first request waits briefly and runs in observe', async () => {
    const get = jest.fn().mockReturnValue(new Promise(() => undefined));
    const settings = withStore(get);
    jest.restoreAllMocks(); // real clock for the real wait
    jest.spyOn((settings as any).logger, 'warn').mockImplementation();
    const started = Date.now();
    expect(await settings.modeFor('subscriptions')).toBe('observe');
    expect(Date.now() - started).toBeLessThan(2_000);
    const again = Date.now();
    expect(await settings.modeFor('subscriptions')).toBe('observe');
    expect(Date.now() - again).toBeLessThan(100);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('store going down later: the last value read stays in force', async () => {
    const get = jest.fn().mockResolvedValueOnce(stored('enforce'));
    const settings = withStore(get);
    expect(await settings.modeFor('subscriptions')).toBe('enforce');
    get.mockRejectedValue(new Error('ECONNRESET'));
    for (let round = 0; round < 3; round += 1) {
      clock += 16_000;
      expect(await settings.modeFor('subscriptions')).toBe('enforce');
      await tick();
      expect(await settings.modeFor('checkout')).toBe('off');
    }
    expect(get).toHaveBeenCalledTimes(4);
  });

  it('with the store down the interceptor hands every request on', async () => {
    const store = new AccessStore({ client: null } as any);
    jest.spyOn(store, 'get').mockRejectedValue(new Error('ECONNREFUSED'));
    jest.spyOn(store, 'increment').mockRejectedValue(new Error('ECONNREFUSED'));
    jest.spyOn(store, 'size').mockRejectedValue(new Error('ECONNREFUSED'));
    const settings = new AccessSettingsService(store);
    jest.spyOn((settings as any).logger, 'warn').mockImplementation();
    const observations = new AccessObservationsService(store);
    jest.spyOn((observations as any).logger, 'warn').mockImplementation();
    jest.spyOn((observations as any).logger, 'debug').mockImplementation();
    const interceptor = new AccessPolicyInterceptor(settings, observations, configService);
    for (const key of MONEY_AND_PLAN_ROUTES) {
      for (const kind of REQUEST_KINDS) {
        expect(
          await outcome(interceptor, routeOf(key), { method: 'POST', ...REQUESTS[kind] }),
        ).toBe(HANDLED);
      }
    }
    await tick();
    // One failed write pauses the counters: the store is not tried per request.
    expect((store.size as jest.Mock).mock.calls.length).toBeLessThanOrEqual(2);
    expect(store.increment).not.toHaveBeenCalled();
  });
});

/** Stands in for the token guards: the caller is whoever the header names. */
@Injectable()
class HeaderCallerGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const kind = req.headers['x-test-caller'] as keyof typeof REQUESTS | undefined;
    if (!kind) return false;
    Object.assign(req, REQUESTS[kind]);
    return true;
  }
}

@Controller('v1/sample')
@UseGuards(HeaderCallerGuard)
class SampleController {
  @Post('pay')
  @Access(Session(), Machine({ credential: 'key' }), { enforced: false })
  pay() {
    return { paid: true };
  }

  @Get('undeclared')
  undeclared() {
    return { ok: true };
  }
}

describe('access policy over HTTP', () => {
  let app: INestApplication;
  let settings: AccessSettingsService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [DiscoveryModule],
      controllers: [SampleController, AccessAdminController],
      providers: [
        { provide: ConfigService, useValue: configService },
        RedisService,
        AccessStore,
        AccessSettingsService,
        AccessObservationsService,
        HeaderCallerGuard,
        { provide: APP_INTERCEPTOR, useClass: AccessPolicyInterceptor },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(HeaderCallerGuard)
      .overrideGuard(RolesGuard)
      .useValue({
        canActivate: (context: ExecutionContext) =>
          context.switchToHttp().getRequest().user?.platformRole === 'superadmin',
      })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    settings = app.get(AccessSettingsService);
    jest.spyOn((app.get(AccessObservationsService) as any).logger, 'warn').mockImplementation();
    jest.spyOn((settings as any).logger, 'warn').mockImplementation();
  });

  afterAll(async () => {
    await app.close();
  });

  const call = (caller: string, path = '/v1/sample/pay') =>
    request(app.getHttpServer()).post(path).set('x-test-caller', caller);
  const groups = ['admin', 'sample'];

  it('answers the same with the comparison off and in observe, for every caller', async () => {
    const answers = async () => {
      const seen: Record<string, unknown> = {};
      for (const kind of REQUEST_KINDS) {
        const res = await call(kind);
        seen[kind] = { status: res.status, body: res.body };
      }
      seen.undeclared = (
        await request(app.getHttpServer())
          .get('/v1/sample/undeclared')
          .set('x-test-caller', 'machine')
      ).body;
      seen.refusedByGuard = (await request(app.getHttpServer()).post('/v1/sample/pay')).status;
      return seen;
    };
    await settings.update({ mode: 'off' }, groups);
    const off = await answers();
    await settings.update({ mode: 'observe' }, groups);
    const observe = await answers();
    expect(observe).toEqual(off);
    expect(off.thirdPartyApp).toEqual({ status: 201, body: { paid: true } });
    expect(off.refusedByGuard).toBe(403);
  });

  it('refuses in enforce with a stable error, and only who the policy does not name', async () => {
    await settings.update({ mode: 'enforce' }, groups);
    for (const kind of ['thirdPartyApp', 'mcpPerson', 'machine', 'walletAgent'] as const) {
      const res = await call(kind);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ statusCode: 403, error: ACCESS_POLICY_DENIED });
    }
    expect((await call('person')).body).toEqual({ paid: true });
    expect((await call('serviceKey')).body).toEqual({ paid: true });
    expect(
      (
        await request(app.getHttpServer())
          .get('/v1/sample/undeclared')
          .set('x-test-caller', 'machine')
      ).body,
    ).toEqual({ ok: true });
    await settings.update({ mode: 'observe' }, groups);
  });

  it('gives the operator the mode, the groups and the counts, and nobody else', async () => {
    const http = () => request(app.getHttpServer());
    expect(
      (await http().get('/v1/admin/access/settings').set('x-test-caller', 'person')).status,
    ).toBe(403);
    expect(
      (await http().get('/v1/admin/access/would-deny').set('x-test-caller', 'serviceKey')).status,
    ).toBe(403);
    expect(
      (
        await http()
          .put('/v1/admin/access/settings')
          .set('x-test-caller', 'person')
          .send({ mode: 'off' })
      ).status,
    ).toBe(403);

    const view = await http().get('/v1/admin/access/settings').set('x-test-caller', 'operator');
    expect(view.body).toMatchObject({
      mode: 'observe',
      groups: {},
      defaultMode: 'observe',
      modes: ['off', 'observe', 'enforce'],
      shared: false,
      availableGroups: [
        { group: 'admin', routes: 3, targets: 0 },
        { group: 'sample', routes: 1, targets: 1 },
      ],
    });

    const put = (body: object) =>
      http().put('/v1/admin/access/settings').set('x-test-caller', 'operator').send(body);
    expect((await put({ groups: { nowhere: 'enforce' } })).status).toBe(400);
    expect((await put({ groups: { sample: 'sometimes' } })).status).toBe(400);
    expect((await put({ groups: ['sample'] })).status).toBe(400);
    expect((await put({ mode: 'sometimes' })).status).toBe(400);
    const changed = await put({ groups: { sample: 'enforce' } });
    expect(changed.body).toMatchObject({ mode: 'observe', groups: { sample: 'enforce' } });
    expect((await call('thirdPartyApp')).status).toBe(403);
    expect((await put({ groups: {} })).body.groups).toEqual({});
    expect((await call('thirdPartyApp')).status).toBe(201);

    const counts = await http()
      .get('/v1/admin/access/would-deny?days=3')
      .set('x-test-caller', 'operator');
    expect(counts.body.days).toBe(3);
    expect(counts.body.routes).toEqual([
      { route: 'POST /v1/sample/pay', group: 'sample', count: counts.body.total },
    ]);
    const row = counts.body.rows.find((r: any) => r.principal === 'machine');
    expect(row).toMatchObject({
      route: 'POST /v1/sample/pay',
      group: 'sample',
      principal: 'machine',
      client: null,
      reason: 'subject_not_person',
    });
    expect(row.count).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(counts.body)).not.toMatch(/did:|example\.test/);
  });
});

describe('would-deny counters', () => {
  it('adds the days up and stops telling clients apart past the cap', async () => {
    const store = new AccessStore({ client: null } as any);
    const observations = new AccessObservationsService(store);
    jest.spyOn((observations as any).logger, 'warn').mockImplementation();
    const event = {
      route: 'POST /v1/x',
      group: 'x',
      mode: 'observe' as const,
      policy: 'session',
      enforced: false,
      principal: 'agent-for-person',
      audience: 'mcp',
      act: true,
      emailVerified: false,
      reason: 'acts_for_person',
    };
    const today = new Date('2026-12-24T12:00:00Z');
    const yesterday = new Date('2026-12-23T12:00:00Z');
    observations.record({ ...event, clientId: 'a' }, yesterday);
    await new Promise((resolve) => setImmediate(resolve));
    observations.record({ ...event, clientId: 'a' }, today);
    observations.record({ ...event, clientId: 'b' }, today);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await observations.wouldDeny(2, today)).toEqual([
      { ...row('a'), count: 2, lastSeen: '2026-12-24' },
      { ...row('b'), count: 1, lastSeen: '2026-12-24' },
    ]);
    expect(await observations.wouldDeny(1, yesterday)).toEqual([
      { ...row('a'), count: 1, lastSeen: '2026-12-23' },
    ]);

    jest.spyOn(store, 'size').mockResolvedValue(5_000);
    for (const clientId of ['c', 'd']) observations.record({ ...event, clientId }, today);
    await new Promise((resolve) => setImmediate(resolve));
    const rows = await observations.wouldDeny(1, today);
    expect(rows.find((r) => r.client === 'other')?.count).toBe(2);
    expect(rows.some((r) => r.client === 'c' || r.client === 'd')).toBe(false);

    function row(client: string) {
      return {
        route: 'POST /v1/x',
        principal: 'agent-for-person',
        client,
        reason: 'acts_for_person',
      };
    }
  });
});
