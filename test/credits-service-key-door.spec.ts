import 'reflect-metadata';
import * as request from 'supertest';
import { sign } from 'jsonwebtoken';
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { JwtOrServiceGuard } from '../src/auth/guards/jwt-or-service.guard';
import { ServiceAuthGuard } from '../src/auth/guards/service-auth.guard';
import { JwtPayload, JwtStrategy } from '../src/auth/strategies/jwt.strategy';
import { ProblemDetailsFilter } from '../src/common/problem/problem.filter';
import { ProblemSettingsService } from '../src/common/problem/problem-settings.service';
import { PrismaService } from '../src/common/services/prisma.service';
import { CreditsController } from '../src/credits/credits.controller';
import { CreditsService } from '../src/credits/credits.service';
import { MeteringService } from '../src/credits/metering.service';
import { routesOf } from './support/route-inventory';

/**
 * POST /v1/credits/consume and POST /v1/credits/adjust are a product's own
 * calls: they are declared `Machine({ credential: 'key' })` and the guard on
 * them takes a service key and nothing else.
 *
 * Over HTTP, with the real guard and tokens the real strategy would verify:
 * no token of a person, of an application acting for one, of an operator or
 * of a machine client reaches the ledger, and a service key charges within
 * its own service whatever the body and whatever token rides with it.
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
  'a person signed in to the billing frontend': { sub: PERSON, aud: FIRST_PARTY },
  'a person whose e-mail is verified': { sub: PERSON, aud: FIRST_PARTY, email_verified: true },
  "a person's token forwarded by a product": { sub: PERSON, aud: 'atlas' },
  'an operator': { sub: PERSON, aud: FIRST_PARTY, platform_role: 'superadmin' },
  'a demo session': { sub: PERSON, aud: FIRST_PARTY, demo: true },
  'an application acting for a person': {
    sub: PERSON,
    aud: `${BASE}/mcp`,
    scope: 'billing:account',
    act: ACT,
  },
  'a machine client as its own subject': {
    sub: CLIENT,
    aud: `${BASE}/mcp`,
    scope: 'billing:account',
  },
} satisfies Record<string, JwtPayload>;

const bearer = (claims: JwtPayload) =>
  `Bearer ${sign(claims, SECRET, { algorithm: 'HS256', expiresIn: '5m' })}`;

const KEY_A = 'sk_test_placeholder_service_a';
const KEY_OFF = 'sk_test_placeholder_switched_off';
const SERVICES: Record<string, { id: string; code: string; isActive: boolean }> = {
  [KEY_A]: { id: 'service-a', code: 'product-a', isActive: true },
  [KEY_OFF]: { id: 'service-off', code: 'product-off', isActive: false },
};

const OTHER_SERVICE = '22222222-2222-4222-8222-222222222222';
const CONSUME = { userId: PERSON, amount: 5, serviceId: OTHER_SERVICE };
const ADJUST = { userId: PERSON, amount: 5, serviceId: OTHER_SERVICE };

describe('the credits routes a product calls with its service key', () => {
  let app: INestApplication;
  const credits = {
    consume: jest.fn(),
    adminAdjust: jest.fn(),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [CreditsController],
      providers: [
        { provide: ConfigService, useValue: config },
        {
          provide: PrismaService,
          useValue: {
            service: {
              findUnique: async ({ where }: any) => SERVICES[where.apiKey] ?? null,
            },
          },
        },
        { provide: CreditsService, useValue: credits },
        { provide: MeteringService, useValue: {} },
        { provide: ProblemSettingsService, useValue: { legacyMembers: () => true } },
        { provide: APP_FILTER, useClass: ProblemDetailsFilter },
        JwtStrategy,
        JwtAuthGuard,
        JwtOrServiceGuard,
        ServiceAuthGuard,
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    credits.consume.mockReset().mockResolvedValue({ success: true, remainingBalance: 95 });
    credits.adminAdjust.mockReset().mockResolvedValue({ balance: 105 });
  });

  const post = (path: string, headers: Record<string, string>, body: object) =>
    request(app.getHttpServer()).post(path).set(headers).send(body);

  it('are declared for a service key, and guarded by the guard that takes only one', () => {
    const routes = routesOf(AppModule).filter((route) =>
      ['POST /v1/credits/consume', 'POST /v1/credits/adjust'].includes(route.key),
    );
    expect(routes).toHaveLength(2);
    for (const route of routes) {
      expect(route.guards).toEqual(['ServiceAuthGuard']);
      expect(route.policy).toEqual([{ door: 'machine', credential: 'key' }]);
      expect(route.enforced).toBe(true);
    }
  });

  describe.each(Object.entries(TOKENS))('%s', (_name, claims) => {
    it('is refused on consume, and nothing is charged', async () => {
      const res = await post('/v1/credits/consume', { authorization: bearer(claims) }, CONSUME);
      expect(res.status).toBe(401);
      expect(credits.consume).not.toHaveBeenCalled();
    });

    it('is refused on adjust, and nothing is adjusted', async () => {
      const res = await post('/v1/credits/adjust', { authorization: bearer(claims) }, ADJUST);
      expect(res.status).toBe(401);
      expect(credits.adminAdjust).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['no credential', {}],
    ['a key that names no service', { 'x-api-key': 'sk_test_placeholder_unknown' }],
    ['the key of a service that is switched off', { 'x-api-key': KEY_OFF }],
  ] as Array<[string, Record<string, string>]>)('%s is refused on both', async (_name, headers) => {
    expect((await post('/v1/credits/consume', headers, CONSUME)).status).toBe(401);
    expect((await post('/v1/credits/adjust', headers, ADJUST)).status).toBe(401);
    expect(credits.consume).not.toHaveBeenCalled();
    expect(credits.adminAdjust).not.toHaveBeenCalled();
  });

  it('a service key charges the customer it names, within its own service', async () => {
    const res = await post('/v1/credits/consume', { 'x-api-key': KEY_A }, CONSUME);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, remainingBalance: 95 });
    expect(credits.consume).toHaveBeenCalledTimes(1);
    // The service of the key, never the one the body names.
    expect(credits.consume).toHaveBeenCalledWith(
      expect.objectContaining({ userId: PERSON, amount: 5, serviceId: 'service-a' }),
    );
  });

  it('a service key with an idempotencyKey stores it as the service’s own', async () => {
    await post(
      '/v1/credits/consume',
      { 'x-api-key': KEY_A },
      { ...CONSUME, idempotencyKey: 'call-1' },
    ).expect(200);
    expect(credits.consume).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: 'consume:svc:service-a:call-1' }),
    );
  });

  it('a service key adjusts within its own service', async () => {
    const res = await post('/v1/credits/adjust', { 'x-api-key': KEY_A }, ADJUST);
    expect(res.status).toBe(200);
    expect(credits.adminAdjust).toHaveBeenCalledWith(
      expect.objectContaining({ userId: PERSON, amount: 5, serviceId: 'service-a' }),
    );
  });

  it('a service key is the caller whatever token rides with it', async () => {
    const headers = {
      'x-api-key': KEY_A,
      authorization: bearer(TOKENS['a person signed in to the billing frontend']),
    };
    await post('/v1/credits/consume', headers, CONSUME).expect(200);
    expect(credits.consume).toHaveBeenCalledWith(
      expect.objectContaining({ userId: PERSON, serviceId: 'service-a' }),
    );
  });

  it('a body without a customer is a 400 for a service key', async () => {
    const res = await post('/v1/credits/consume', { 'x-api-key': KEY_A }, { amount: 5 });
    expect(res.status).toBe(400);
    expect(credits.consume).not.toHaveBeenCalled();
  });
});
