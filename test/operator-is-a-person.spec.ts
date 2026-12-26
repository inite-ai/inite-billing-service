import 'reflect-metadata';
import * as request from 'supertest';
import { sign } from 'jsonwebtoken';
import { Controller, ExecutionContext, Get, INestApplication, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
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
import { Roles } from '../src/auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { JwtOrServiceGuard } from '../src/auth/guards/jwt-or-service.guard';
import { RolesGuard } from '../src/auth/guards/roles.guard';
import { ServiceOrOperatorGuard } from '../src/auth/guards/service-or-operator.guard';
import {
  effectiveRoles,
  isPlatformOperator,
  isPlatformOperatorToken,
} from '../src/auth/platform-operator';
import { audienceMap } from '../src/auth/token-audience';
import { sessionTokenRefusal } from '../src/auth/session-token';
import { JwtPayload, JwtStrategy } from '../src/auth/strategies/jwt.strategy';
import { ProblemDetailsFilter } from '../src/common/problem/problem.filter';
import { ProblemSettingsService } from '../src/common/problem/problem-settings.service';
import { PrismaService } from '../src/common/services/prisma.service';
import { routesOf, type RouteRecord } from './support/route-inventory';

/**
 * A token on a first-party audience whose subject is not a person: an OAuth
 * client acting as itself (`client_credentials`), or an agent on its own
 * identity (`did:web`).
 *
 * Two rules, held in two places.
 *
 * 1. It is never an operator. The operator claim on such a token is not
 *    honoured, in every access-policy mode: the operator routes refuse it.
 * 2. Whether it may use a route for a signed-in person is the declared
 *    policy's to say (`Session()` names a person), and the comparison in
 *    src/access holds that under the mode of the route's group: `observe`
 *    (the default) lets the request through and counts it with the reason
 *    `subject_not_person`; `enforce` refuses it.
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
const AGENT = `did:web:auth.test:agents:${CLIENT}`;
const NOT_PERSONS = [CLIENT, 'co_acme', '00000000-0000-4000-8000-000000000001', AGENT];
const OPERATOR = { aud: FIRST_PARTY, platform_role: 'superadmin', roles: ['admin'] };

const bearer = (claims: object) =>
  `Bearer ${sign(claims, SECRET, { algorithm: 'HS256', expiresIn: 60 })}`;

describe('the operator claim', () => {
  it('names an operator on a person’s token', () => {
    expect(isPlatformOperatorToken({ sub: PERSON, ...OPERATOR })).toBe(true);
    expect(effectiveRoles({ sub: PERSON, ...OPERATOR })).toEqual(['admin']);
    expect(isPlatformOperator({ platformRole: 'superadmin' })).toBe(true);
  });

  it.each(NOT_PERSONS)('names nobody on a token whose subject is %s', async (sub) => {
    expect(isPlatformOperatorToken({ sub, ...OPERATOR })).toBe(false);
    expect(effectiveRoles({ sub, ...OPERATOR })).toEqual([]);
    // What the strategy leaves on the request is no operator to any reader.
    const user = await new JwtStrategy(config).validate({ sub, ...OPERATOR });
    expect(user.roles).toEqual([]);
    expect(isPlatformOperator(user)).toBe(false);
  });

  it('names nobody on a token with no subject', () => {
    expect(isPlatformOperatorToken({ ...OPERATOR })).toBe(false);
  });

  it('leaves the roles of the subject’s own organisation as they are', () => {
    expect(effectiveRoles({ sub: CLIENT, ...OPERATOR, roles: ['admin', 'member'] })).toEqual([
      'member',
    ]);
  });
});

@Controller('probe')
class ProbeController {
  @Get('operator')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  operator() {
    return { ok: true };
  }

  @Get('key-or-operator')
  @UseGuards(JwtOrServiceGuard, ServiceOrOperatorGuard)
  keyOrOperator() {
    return { ok: true };
  }

  @Get('session')
  @UseGuards(JwtAuthGuard)
  session() {
    return { ok: true };
  }
}

describe('operator routes over HTTP, with the real strategy and guards', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ProbeController],
      providers: [
        { provide: ConfigService, useValue: config },
        { provide: PrismaService, useValue: { service: { findUnique: async () => null } } },
        { provide: ProblemSettingsService, useValue: { legacyMembers: () => true } },
        { provide: APP_FILTER, useClass: ProblemDetailsFilter },
        JwtStrategy,
        JwtAuthGuard,
        JwtOrServiceGuard,
        RolesGuard,
        ServiceOrOperatorGuard,
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  const get = (path: string, claims: object) =>
    request(app.getHttpServer())
      .get(path)
      .set({ authorization: bearer(claims) });

  it('admits a person who is an operator', async () => {
    expect((await get('/probe/operator', { sub: PERSON, ...OPERATOR })).status).toBe(200);
    expect((await get('/probe/key-or-operator', { sub: PERSON, ...OPERATOR })).status).toBe(200);
  });

  it.each(NOT_PERSONS)('refuses the operator claim on the subject %s', async (sub) => {
    expect((await get('/probe/operator', { sub, ...OPERATOR })).status).toBe(403);
    expect((await get('/probe/key-or-operator', { sub, ...OPERATOR })).status).toBe(403);
  });

  it('does not refuse such a token at the session guard itself', async () => {
    // What a session route does with it is the mode's to say: below.
    for (const sub of NOT_PERSONS) {
      expect((await get('/probe/session', { sub, aud: FIRST_PARTY })).status).toBe(200);
    }
  });
});

describe('a session route and a subject that is not a person, under the mode', () => {
  const routes = routesOf(AppModule);
  const strategy = new JwtStrategy(config);
  const audiences = audienceMap(config);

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

  async function outcome(interceptor: AccessPolicyInterceptor, route: RouteRecord, req: object) {
    const context = {
      getType: () => 'http',
      getHandler: () => route.handlerRef,
      getClass: () => route.controllerClass,
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext;
    try {
      return await lastValueFrom(
        await interceptor.intercept(context, { handle: () => of({ handled: true }) }),
      );
    } catch (error: any) {
      return { status: error.getStatus?.(), ...error.getResponse?.() };
    }
  }

  /** [route, group, claims] */
  const CASES: Array<[string, string, JwtPayload]> = [
    ['POST /v1/checkout/sessions', 'checkout', { sub: CLIENT, aud: FIRST_PARTY }],
    ['GET /v1/credits/me', 'credits', { sub: 'co_acme', aud: 'atlas' }],
    ['POST /v1/subscriptions/cancel', 'subscriptions', { sub: AGENT, aud: FIRST_PARTY }],
    ['GET /v1/admin/stats', 'admin', { sub: CLIENT, ...OPERATOR }],
  ];

  describe.each(CASES)('%s', (key, group, claims) => {
    const route = routes.find((r) => r.key === key)!;
    let req: { method: string; headers: object; user: any };

    beforeEach(async () => {
      req = { method: route.method, headers: {}, user: await strategy.validate(claims) };
    });

    it('is a session as far as audience and `act` go', () => {
      expect(sessionTokenRefusal(req.user, audiences)).toBeNull();
    });

    it('observe: goes through and is counted', async () => {
      const { interceptor, record, ready } = comparison('observe');
      await ready;
      expect(await outcome(interceptor, route, req)).toEqual({ handled: true });
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({
          route: key,
          group,
          mode: 'observe',
          reason: 'subject_not_person',
        }),
      );
    });

    it('enforce for its group alone: refused', async () => {
      const { interceptor, ready } = comparison('observe', { [group]: 'enforce' });
      await ready;
      expect(await outcome(interceptor, route, req)).toMatchObject({
        status: 403,
        error: ACCESS_POLICY_DENIED,
        reason: 'subject_not_person',
      });
    });

    it('off: goes through and nothing is counted', async () => {
      const { interceptor, record, ready } = comparison('off');
      await ready;
      expect(await outcome(interceptor, route, req)).toEqual({ handled: true });
      expect(record).not.toHaveBeenCalled();
    });
  });

  it('a person’s session is admitted in enforce and not counted', async () => {
    const route = routes.find((r) => r.key === 'POST /v1/checkout/sessions')!;
    const req = {
      method: 'POST',
      headers: {},
      user: await strategy.validate({ sub: PERSON, aud: FIRST_PARTY }),
    };
    const { interceptor, record, ready } = comparison('enforce');
    await ready;
    expect(await outcome(interceptor, route, req)).toEqual({ handled: true });
    expect(record).not.toHaveBeenCalled();
  });
});
