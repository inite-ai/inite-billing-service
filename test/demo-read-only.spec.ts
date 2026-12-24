import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import * as request from 'supertest';
import { sign } from 'jsonwebtoken';
import { INestApplication, RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { JwtOrServiceGuard } from '../src/auth/guards/jwt-or-service.guard';
import { JwtPayload, JwtStrategy } from '../src/auth/strategies/jwt.strategy';
import {
  DEMO_ORG_COMPANY_ID,
  DEMO_ORG_ID,
  DEMO_READ_ONLY,
  isDemoSession,
  isDemoToken,
} from '../src/auth/demo-session';
import { isPlatformOperator } from '../src/auth/platform-operator';
import { callerMetadata } from '../src/credits/credit-company';
import { CheckoutController } from '../src/checkout/checkout.controller';
import {
  CheckoutLinkOrJwtGuard,
  CheckoutLinkOrJwtOrServiceGuard,
} from '../src/checkout/checkout-link.guard';
import { SubscriptionsController } from '../src/subscriptions/subscriptions.controller';
import { AgentTokenGuard } from '../src/wallet/agent-token.guard';
import { SelfAgentGuard } from '../src/wallet/self-agent.guard';
import { WalletController } from '../src/wallet/wallet.controller';
import { PrismaService } from '../src/common/services/prisma.service';

/**
 * A demo session reads billing and writes nothing.
 *
 * The personas of the public product demo are shared by every visitor. Their
 * tokens were refused on the platform admin routes only; on a customer route
 * they were a customer. A demo session is now told by the `demo` claim or by
 * the demo organisation, and is refused on every write behind a guard that
 * takes a person's token, and on the wallet altogether.
 *
 * The routes are found from the controllers' own metadata and called over
 * HTTP with tokens the real strategy verifies: a new route behind one of
 * these guards is covered the day it is written.
 */

const SECRET = 'test-secret';
const config = {
  get: (key: string) => ({ JWT_SECRET: SECRET, NODE_ENV: 'test' })[key],
} as unknown as ConfigService;

const OTHER_ORG = '5b387cbf-e9f6-403a-90d2-a75f07702c00';
const CUSTOMER: JwtPayload = {
  sub: 'did:key:zCustomer',
  roles: ['owner'],
  org_id: OTHER_ORG,
  org_role: 'owner',
};
/** A demo persona, as INITE Auth signs it. */
const DEMO: JwtPayload = {
  sub: 'did:key:zDemoOwner',
  roles: ['owner'],
  org_id: DEMO_ORG_ID,
  org_role: 'owner',
  demo: true,
};
/** The same persona on a token without the claim. */
const DEMO_BY_ORG: JwtPayload = { ...DEMO, demo: undefined };
delete DEMO_BY_ORG.demo;
/** The claim alone, on a token of no organisation. */
const DEMO_BY_CLAIM: JwtPayload = { sub: 'did:key:zDemoOwner', demo: true };

const bearer = (claims: JwtPayload) =>
  `Bearer ${sign(claims as object, SECRET, { algorithm: 'HS256', expiresIn: 60 })}`;

const SERVICE_KEY = 'sk_test_service';

type ControllerClass = new (...args: any[]) => unknown;

function allControllers(): ControllerClass[] {
  const found = new Set<ControllerClass>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (
        entry.name.endsWith('.ts') &&
        !entry.name.endsWith('.d.ts') &&
        entry.name !== 'main.ts' &&
        fs.readFileSync(file, 'utf8').includes('@Controller(')
      ) {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const exported = require(file) as Record<string, unknown>;
        for (const value of Object.values(exported)) {
          if (typeof value === 'function' && Reflect.hasMetadata(PATH_METADATA, value)) {
            found.add(value as ControllerClass);
          }
        }
      }
    }
  };
  walk(path.join(__dirname, '..', 'src'));
  return [...found];
}

type Verb = 'get' | 'post' | 'put' | 'patch' | 'delete';
const VERBS: Partial<Record<RequestMethod, Verb>> = {
  [RequestMethod.GET]: 'get',
  [RequestMethod.POST]: 'post',
  [RequestMethod.PUT]: 'put',
  [RequestMethod.PATCH]: 'patch',
  [RequestMethod.DELETE]: 'delete',
  // An `@All` route is a write when it is written to.
  [RequestMethod.ALL]: 'post',
};

interface Route {
  controller: ControllerClass;
  handler: string;
  verb: Verb;
  path: string;
  guards: unknown[];
}

function routesOf(controller: ControllerClass): Route[] {
  const prefixes = [Reflect.getMetadata(PATH_METADATA, controller) ?? ''].flat() as string[];
  const routes: Route[] = [];
  for (const handler of Object.getOwnPropertyNames(controller.prototype)) {
    const fn = controller.prototype[handler];
    if (handler === 'constructor' || typeof fn !== 'function') continue;
    if (!Reflect.hasMetadata(METHOD_METADATA, fn)) continue;
    const verb = VERBS[Reflect.getMetadata(METHOD_METADATA, fn) as RequestMethod];
    if (!verb) throw new Error(`${controller.name}.${handler}: a method this test does not call`);
    const guards = [
      ...(Reflect.getMetadata(GUARDS_METADATA, controller) ?? []),
      ...(Reflect.getMetadata(GUARDS_METADATA, fn) ?? []),
    ];
    for (const prefix of prefixes) {
      for (const sub of [Reflect.getMetadata(PATH_METADATA, fn) ?? ''].flat() as string[]) {
        const full = [prefix, sub]
          .map((part) => part.replace(/^\/+|\/+$/g, ''))
          .filter(Boolean)
          .join('/')
          .replace(/:[A-Za-z0-9_]+/g, '11111111-1111-4111-8111-111111111111');
        routes.push({ controller, handler, verb, path: `/${full}`, guards });
      }
    }
  }
  return routes;
}

/** The guards that let a person's token in. */
const PERSON_GUARDS: unknown[] = [
  JwtAuthGuard,
  JwtOrServiceGuard,
  CheckoutLinkOrJwtGuard,
  CheckoutLinkOrJwtOrServiceGuard,
  AgentTokenGuard,
  SelfAgentGuard,
];
/** Those that also take the selling service's key. */
const KEY_GUARDS: unknown[] = [JwtOrServiceGuard, CheckoutLinkOrJwtOrServiceGuard];
/** Closed to a demo session on every method. */
const WALLET_GUARDS: unknown[] = [AgentTokenGuard, SelfAgentGuard];

const name = (route: Route) => `${route.verb} ${route.path}`;
const isWallet = (route: Route) =>
  route.controller === WalletController || route.guards.some((g) => WALLET_GUARDS.includes(g));

describe('a demo token', () => {
  const strategy = new JwtStrategy(config);

  it('is told by the claim or by the demo organisation', async () => {
    for (const claims of [
      DEMO,
      DEMO_BY_ORG,
      DEMO_BY_CLAIM,
      { ...CUSTOMER, demo: 'true' },
      { ...CUSTOMER, org_id: DEMO_ORG_ID.toUpperCase() },
      { ...CUSTOMER, org_id: undefined, org: DEMO_ORG_COMPANY_ID },
    ]) {
      expect(isDemoToken(claims)).toBe(true);
      const user = await strategy.validate(claims as JwtPayload);
      expect(user.demo).toBe(true);
      expect(isDemoSession(user)).toBe(true);
    }
    for (const claims of [CUSTOMER, { ...CUSTOMER, demo: false }, { sub: 'did:key:zNoOrg' }]) {
      expect(isDemoToken(claims)).toBe(false);
      const user = await strategy.validate(claims as JwtPayload);
      expect(user).not.toHaveProperty('demo');
      expect(isDemoSession(user)).toBe(false);
    }
  });

  it('of the demo organisation is never an operator, claim or no claim', async () => {
    const user = await strategy.validate({ ...DEMO_BY_ORG, platform_role: 'superadmin' });
    expect(user.roles).not.toContain('admin');
    expect(isPlatformOperator(user)).toBe(false);
    expect(isPlatformOperator({ platformRole: 'superadmin', orgId: DEMO_ORG_ID })).toBe(false);
  });

  it('is not what a service key is', () => {
    expect(isDemoSession({ isService: true, demo: true })).toBe(false);
    expect(isDemoSession(undefined)).toBe(false);
  });
});

describe('routes that take a person’s token', () => {
  const routes = allControllers().flatMap(routesOf);
  const personRoutes = routes.filter((route) =>
    route.guards.some((g) => PERSON_GUARDS.includes(g)),
  );
  const writes = personRoutes.filter((route) => route.verb !== 'get');
  const reads = personRoutes.filter((route) => route.verb === 'get');
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [...new Set(personRoutes.map((route) => route.controller))],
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

  const call = (route: Route, headers: Record<string, string>) =>
    request(app.getHttpServer())[route.verb](route.path).set(headers).send({});

  const refusedAsDemo = (res: request.Response) =>
    res.status === 403 && res.body?.error === DEMO_READ_ONLY;

  it('finds them: checkout, trial, cancel, credits and the wallet among them', () => {
    expect(writes.length).toBeGreaterThan(40);
    expect(writes.map(name)).toEqual(
      expect.arrayContaining([
        'post /v1/checkout/sessions',
        'post /v1/checkout/sessions/11111111-1111-4111-8111-111111111111/pay',
        'post /v1/subscriptions/trial',
        'post /v1/subscriptions/cancel',
        'post /v1/subscriptions/resume',
        'post /v1/credits/consume',
        'post /v1/assistant/chat',
        'post /v1/wallet',
        'post /v1/wallet/topups/pix',
        'post /v1/wallet/withdrawals',
        'post /mcp',
      ]),
    );
    expect(reads.map(name)).toEqual(
      expect.arrayContaining(['get /v1/subscriptions/me', 'get /v1/wallet']),
    );
  });

  it('refuses a demo session on every write, by the claim and by the organisation', async () => {
    const let_in: string[] = [];
    for (const route of writes) {
      for (const [who, claims] of [
        ['demo', DEMO],
        ['demo organisation, no claim', DEMO_BY_ORG],
        ['demo claim, no organisation', DEMO_BY_CLAIM],
      ] as const) {
        const res = await call(route, { authorization: bearer(claims) });
        if (!refusedAsDemo(res)) let_in.push(`${who}: ${name(route)} → ${res.status}`);
      }
    }
    expect(let_in).toEqual([]);
  }, 120_000);

  it('refuses a demo session on the wallet altogether, reads included', async () => {
    const walletRoutes = personRoutes.filter(isWallet);
    expect(walletRoutes.filter((route) => route.verb === 'get').length).toBeGreaterThan(3);
    const let_in: string[] = [];
    for (const route of walletRoutes) {
      for (const claims of [DEMO, DEMO_BY_ORG]) {
        const res = await call(route, { authorization: bearer(claims) });
        if (!refusedAsDemo(res)) let_in.push(`${name(route)} → ${res.status}`);
      }
    }
    expect(let_in).toEqual([]);
  }, 120_000);

  it('lets a demo session read everything else', async () => {
    const refused: string[] = [];
    for (const route of reads.filter((r) => !isWallet(r))) {
      const res = await call(route, { authorization: bearer(DEMO_BY_ORG) });
      if (refusedAsDemo(res) || res.status === 401) refused.push(`${name(route)} → ${res.status}`);
    }
    expect(refused).toEqual([]);
  }, 120_000);

  it('refuses no customer as a demo', async () => {
    const refused: string[] = [];
    for (const route of personRoutes) {
      const res = await call(route, { authorization: bearer(CUSTOMER) });
      if (refusedAsDemo(res)) refused.push(name(route));
    }
    expect(refused).toEqual([]);
  }, 120_000);

  it('leaves the selling service’s key what it was, whatever token rides with it', async () => {
    const keyed = writes.filter((route) => route.guards.some((g) => KEY_GUARDS.includes(g)));
    expect(keyed.map(name)).toEqual(
      expect.arrayContaining(['post /v1/checkout/sessions', 'post /v1/subscriptions/trial']),
    );
    const refused: string[] = [];
    for (const route of keyed) {
      const res = await call(route, { 'x-api-key': SERVICE_KEY, authorization: bearer(DEMO) });
      if (refusedAsDemo(res) || res.status === 401) refused.push(`${name(route)} → ${res.status}`);
    }
    expect(refused).toEqual([]);
  }, 120_000);

  it('still answers 401, not 403, to no token and to a bad one', async () => {
    for (const headers of [{}, { authorization: 'Bearer not-a-token' }, { 'x-api-key': 'sk_no' }]) {
      const res = await request(app.getHttpServer())
        .post('/v1/subscriptions/trial')
        .set(headers)
        .send({});
      expect(res.status).toBe(401);
    }
  });
});

describe('`metadata.company_id`', () => {
  const person: { userId: string; roles: string[]; isService?: boolean } = {
    userId: 'did:key:zCustomer',
    roles: [],
  };
  const service = { userId: null, roles: ['service'], isService: true, serviceId: 'svc-1' };

  it('is the service’s to name, never a person’s', () => {
    expect(callerMetadata(service, { company_id: 'c_1', a: 1 })).toEqual({
      company_id: 'c_1',
      a: 1,
    });
    expect(callerMetadata(person, { company_id: 'c_1', a: 1 })).toEqual({ a: 1 });
    expect(callerMetadata(undefined, { company_id: 'c_1' })).toEqual({});
    expect(callerMetadata({ isService: 'yes' }, { company_id: 'c_1' })).toEqual({});
    expect(callerMetadata(person, undefined)).toBeUndefined();
    expect(callerMetadata(person, { a: 1 })).toEqual({ a: 1 });
  });

  it('reaches a trial from a service key only', async () => {
    const startTrial = jest.fn().mockResolvedValue({});
    const controller = new SubscriptionsController({ startTrial } as any);
    const body = () => ({ priceCode: 'pro_monthly', metadata: { company_id: 'c_1', plan: 'pro' } });

    await controller.startTrial({ user: person }, body() as any);
    expect(startTrial).toHaveBeenLastCalledWith('did:key:zCustomer', 'pro_monthly', undefined, {
      plan: 'pro',
    });

    await controller.startTrial({ user: service }, { ...body(), userId: 'did:key:zBuyer' } as any);
    expect(startTrial).toHaveBeenLastCalledWith('did:key:zBuyer', 'pro_monthly', 'svc-1', {
      company_id: 'c_1',
      plan: 'pro',
    });
  });

  it('reaches a checkout from a service key only', async () => {
    const createSession = jest.fn().mockResolvedValue({ sessionId: 's', checkoutUrl: '/c/s' });
    const controller = new CheckoutController(
      { createSession } as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const dto = () => ({ priceCode: 'pack', metadata: { company_id: 'c_1', item: 'x' } }) as any;

    await controller.createCheckoutSession({ user: person, ip: '::1' }, dto());
    expect(createSession.mock.calls[0][0]).toBe('did:key:zCustomer');
    expect(createSession.mock.calls[0][1].metadata).toEqual({ item: 'x' });

    await controller.createCheckoutSession(
      { user: service, ip: '::1' },
      { ...dto(), userId: 'did:key:zBuyer' },
    );
    expect(createSession.mock.calls[1][0]).toBe('did:key:zBuyer');
    expect(createSession.mock.calls[1][1].metadata).toEqual({ company_id: 'c_1', item: 'x' });
  });
});
