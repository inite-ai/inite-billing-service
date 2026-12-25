import 'reflect-metadata';
import * as request from 'supertest';
import { sign } from 'jsonwebtoken';
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AssistantController } from '../src/assistant/assistant.controller';
import { AssistantService } from '../src/assistant/assistant.service';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { JwtOrServiceGuard } from '../src/auth/guards/jwt-or-service.guard';
import { JwtPayload, JwtStrategy } from '../src/auth/strategies/jwt.strategy';
import { ACCESS_POLICY_DENIED } from '../src/common/access-policy';
import { ProblemDetailsFilter } from '../src/common/problem/problem.filter';
import { ProblemSettingsService } from '../src/common/problem/problem-settings.service';
import { PrismaService } from '../src/common/services/prisma.service';
import { BacklogService } from '../src/health/backlog.service';
import { HealthController } from '../src/health/health.controller';
import { HealthService } from '../src/health/health.service';

/**
 * Two routes whose guards hold to their declared policy.
 *
 * `POST /v1/assistant/generate-features` is for an operator (the admin
 * product form is its caller) and `GET /health/backlog` for a product's
 * service key or an operator. Both used to open for any signed-in person.
 * Called over HTTP, with tokens the real strategy verifies and the real guards.
 */
const SECRET = 'test-secret';
const FIRST_PARTY = 'inite-billing';
const env: Record<string, string> = {
  JWT_SECRET: SECRET,
  NODE_ENV: 'test',
  FRONTEND_URL: 'https://billing.test',
  JWT_AUDIENCE: FIRST_PARTY,
};
const config = { get: (key: string) => env[key] } as unknown as ConfigService;

const ORG = '5b387cbf-e9f6-403a-90d2-a75f07702c00';
const TOKENS = {
  person: { sub: 'did:key:zPerson', aud: FIRST_PARTY, roles: ['user'] },
  /** The admin of their own organisation: `admin` in `roles` is not the platform's. */
  orgAdmin: {
    sub: 'did:key:zOrgAdmin',
    aud: FIRST_PARTY,
    roles: ['admin'],
    org_id: ORG,
    org_role: 'admin',
  },
  /** A demo persona, even with the platform claim on it. */
  demo: {
    sub: 'did:key:zDemo',
    aud: FIRST_PARTY,
    roles: ['admin'],
    demo: true,
    platform_role: 'superadmin',
  },
  operator: {
    sub: 'did:key:zOperator',
    aud: FIRST_PARTY,
    roles: ['user'],
    platform_role: 'superadmin',
  },
} satisfies Record<string, JwtPayload>;

const bearer = (kind: keyof typeof TOKENS) => ({
  authorization: `Bearer ${sign(TOKENS[kind] as object, SECRET, { algorithm: 'HS256', expiresIn: 60 })}`,
});
const SERVICE_KEY = 'sk_test_service';
const NOT_OPERATORS = ['person', 'orgAdmin', 'demo'] as const;

const FEATURES = ['One', 'Two'];
const REPORT = { stalled: false, outbox: { pending: 0 }, webhooks: { pending: 0 } };

describe('routes that enforce their declared policy', () => {
  let app: INestApplication;
  const generateProductFeatures = jest.fn(async () => FEATURES);
  const report = jest.fn(async () => REPORT);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AssistantController, HealthController],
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
        { provide: AssistantService, useValue: { generateProductFeatures } },
        { provide: BacklogService, useValue: { report } },
        { provide: HealthService, useValue: {} },
        { provide: ProblemSettingsService, useValue: { legacyMembers: () => true } },
        { provide: APP_FILTER, useClass: ProblemDetailsFilter },
        JwtStrategy,
        JwtAuthGuard,
        JwtOrServiceGuard,
      ],
    })
      .useMocker(() => ({}))
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    generateProductFeatures.mockClear();
    report.mockClear();
  });

  const isProblem = (res: request.Response, status: number) => {
    expect(res.status).toBe(status);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.body).toMatchObject({ status });
  };

  describe('POST /v1/assistant/generate-features', () => {
    const generate = (headers: Record<string, string>) =>
      request(app.getHttpServer())
        .post('/v1/assistant/generate-features')
        .set(headers)
        .send({ name: 'Pro', type: 'SUBSCRIPTION' });

    it('asks for a credential', async () => {
      isProblem(await generate({}), 401);
      expect(generateProductFeatures).not.toHaveBeenCalled();
    });

    it.each(NOT_OPERATORS)('refuses %s: signed in, not an operator', async (kind) => {
      const res = await generate(bearer(kind));
      isProblem(res, 403);
      // A demo session is refused the write before its role is read.
      expect(res.body.code).toBe(kind === 'demo' ? 'demo_read_only' : 'forbidden');
      expect(generateProductFeatures).not.toHaveBeenCalled();
    });

    it('is not for a service key', async () => {
      isProblem(await generate({ 'x-api-key': SERVICE_KEY }), 401);
      expect(generateProductFeatures).not.toHaveBeenCalled();
    });

    it('answers an operator', async () => {
      const res = await generate(bearer('operator'));
      expect(res.status).toBe(201);
      expect(res.body).toEqual(FEATURES);
      expect(generateProductFeatures).toHaveBeenCalledTimes(1);
    });
  });

  describe('GET /health/backlog', () => {
    const backlog = (headers: Record<string, string>) =>
      request(app.getHttpServer()).get('/health/backlog').set(headers);

    it('asks for a credential', async () => {
      isProblem(await backlog({}), 401);
      isProblem(await backlog({ 'x-api-key': 'sk_not_a_key' }), 401);
      expect(report).not.toHaveBeenCalled();
    });

    it.each(NOT_OPERATORS)('refuses %s: signed in, not an operator', async (kind) => {
      const res = await backlog(bearer(kind));
      isProblem(res, 403);
      expect(res.body).toMatchObject({ code: ACCESS_POLICY_DENIED, reason: 'not_operator' });
      expect(report).not.toHaveBeenCalled();
    });

    it('answers a service key', async () => {
      const res = await backlog({ 'x-api-key': SERVICE_KEY });
      expect(res.status).toBe(200);
      expect(res.body).toEqual(REPORT);
    });

    it('answers an operator', async () => {
      const res = await backlog(bearer('operator'));
      expect(res.status).toBe(200);
      expect(res.body).toEqual(REPORT);
    });

    it('leaves liveness open', async () => {
      const res = await request(app.getHttpServer()).get('/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
    });
  });
});
