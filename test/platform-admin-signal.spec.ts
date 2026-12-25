import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import * as request from 'supertest';
import { CanActivate, ExecutionContext, INestApplication, RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { RolesGuard } from '../src/auth/guards/roles.guard';
import { ROLES_KEY } from '../src/auth/decorators/roles.decorator';
import { JwtPayload, JwtStrategy } from '../src/auth/strategies/jwt.strategy';
import { isPlatformOperator } from '../src/auth/platform-operator';

/**
 * Platform admin comes from the platform claim, not from `roles`.
 *
 * The identity provider writes a person's role in their own organisation into
 * `roles`. Billing opened `/v1/admin/*` (every product's API key, every
 * customer's orders, the payment rails' settings) on `roles ∋ "admin"`, so
 * anyone who registered and made themselves an organisation, and the
 * "manager" persona of a public product demo, was an operator of billing.
 *
 * Every route that asks for the `admin` role is found from the controllers'
 * own metadata and called over HTTP, in three spellings of its path, with the
 * claims the real strategy would have verified: a new platform admin route is
 * covered the day it is written.
 */

const ORG = '5b387cbf-e9f6-403a-90d2-a75f07702c00';

const ORG_ADMIN: JwtPayload = {
  sub: 'did:key:zOrgAdmin',
  roles: ['admin'],
  org_id: ORG,
  org_role: 'admin',
  scope: 'openid profile email',
};
const DEMO_MANAGER: JwtPayload = {
  sub: 'did:key:zDemoManager',
  roles: ['admin'],
  org_id: ORG,
  org_role: 'admin',
  demo: true,
  scope: 'openid profile rent:read',
};
const OPERATOR: JwtPayload = {
  sub: 'did:key:zOperator',
  roles: ['user', 'admin'],
  platform_role: 'superadmin',
  scope: 'openid profile email',
};

const strategy = new JwtStrategy({
  get: (key: string) => ({ JWT_SECRET: 'test-secret', NODE_ENV: 'test' })[key],
} as any);

/** Stands where signature verification does: the claims arrive already verified. */
class VerifiedClaimsGuard implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const header = req.headers['x-test-claims'];
    if (typeof header !== 'string') return false;
    req.user = await strategy.validate(JSON.parse(header));
    return true;
  }
}

type ControllerClass = new (...args: any[]) => unknown;

/** Every controller class in src/, found by loading the files that declare one. */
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

interface Route {
  controller: ControllerClass;
  handler: string;
  method: RequestMethod;
  path: string;
  roles: string[];
}

function routesOf(controller: ControllerClass): Route[] {
  const prefixes = [Reflect.getMetadata(PATH_METADATA, controller) ?? ''].flat() as string[];
  const routes: Route[] = [];
  for (const handler of Object.getOwnPropertyNames(controller.prototype)) {
    const fn = controller.prototype[handler];
    if (handler === 'constructor' || typeof fn !== 'function') continue;
    if (!Reflect.hasMetadata(METHOD_METADATA, fn)) continue;
    const roles: string[] =
      Reflect.getMetadata(ROLES_KEY, fn) ?? Reflect.getMetadata(ROLES_KEY, controller) ?? [];
    for (const prefix of prefixes) {
      for (const sub of [Reflect.getMetadata(PATH_METADATA, fn) ?? ''].flat() as string[]) {
        const full = [prefix, sub]
          .map((part) => part.replace(/^\/+|\/+$/g, ''))
          .filter(Boolean)
          .join('/')
          // A value where the route has a parameter.
          .replace(/:[A-Za-z0-9_]+/g, '11111111-1111-4111-8111-111111111111');
        routes.push({
          controller,
          handler,
          method: Reflect.getMetadata(METHOD_METADATA, fn),
          path: `/${full}`,
          roles,
        });
      }
    }
  }
  return routes;
}

const VERBS: Partial<Record<RequestMethod, 'get' | 'post' | 'put' | 'patch' | 'delete'>> = {
  [RequestMethod.GET]: 'get',
  [RequestMethod.POST]: 'post',
  [RequestMethod.PUT]: 'put',
  [RequestMethod.PATCH]: 'patch',
  [RequestMethod.DELETE]: 'delete',
};

/** The path as written, with `Admin` capitalised, and in capitals throughout. */
const spellings = (p: string) => [p, p.replace(/\/admin(\/|$)/, '/Admin$1'), p.toUpperCase()];

describe('the verified token', () => {
  it('drops an organisation admin’s `admin` and names no operator', async () => {
    const user = await strategy.validate(ORG_ADMIN);
    expect(user.roles).not.toContain('admin');
    expect(user).not.toHaveProperty('platformRole');
    expect(isPlatformOperator(user)).toBe(false);
    // The role in their own organisation is still theirs.
    expect(user).toMatchObject({ orgId: ORG, orgRole: 'admin' });
  });

  it('never makes a demo persona an operator, even with the platform claim on it', async () => {
    for (const payload of [DEMO_MANAGER, { ...DEMO_MANAGER, platform_role: 'superadmin' }]) {
      const user = await strategy.validate(payload);
      expect(user.roles).not.toContain('admin');
      expect(user.demo).toBe(true);
      expect(isPlatformOperator(user)).toBe(false);
    }
    // A `demo` claim of another type is still a demo token.
    const odd = await strategy.validate({ ...OPERATOR, demo: 'true' as any });
    expect(isPlatformOperator(odd)).toBe(false);
  });

  it('takes only the exact claim value', async () => {
    for (const platform_role of ['owner', 'admin', 'SUPERADMIN', ['superadmin'], true, '']) {
      const user = await strategy.validate({ ...ORG_ADMIN, platform_role: platform_role as any });
      expect(user.roles).not.toContain('admin');
      expect(isPlatformOperator(user)).toBe(false);
    }
  });

  it('names the operator, with or without `admin` among the roles', async () => {
    for (const payload of [
      OPERATOR,
      { ...OPERATOR, roles: ['user'] },
      { ...OPERATOR, roles: undefined },
    ]) {
      const user = await strategy.validate(payload);
      expect(user.roles).toContain('admin');
      expect(user.platformRole).toBe('superadmin');
      expect(isPlatformOperator(user)).toBe(true);
    }
  });

  it('is not an operator when a service key, or nothing, stands behind the request', () => {
    expect(isPlatformOperator(undefined)).toBe(false);
    expect(isPlatformOperator({ platformRole: 'superadmin', isService: true })).toBe(false);
    expect(isPlatformOperator({ platformRole: 'superadmin', demo: true })).toBe(false);
  });
});

describe('platform admin routes', () => {
  const controllers = allControllers();
  const routes = controllers.flatMap(routesOf);
  const adminRoutes = routes.filter((route) => route.roles.includes('admin'));
  const adminControllers = [...new Set(adminRoutes.map((route) => route.controller))];
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ controllers: adminControllers })
      // The services behind the routes are not what is tested: a refused
      // request never reaches one.
      .useMocker(() => ({}))
      .overrideGuard(JwtAuthGuard)
      .useValue(new VerifiedClaimsGuard())
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  const call = (route: Route, url: string, claims: JwtPayload) =>
    request(app.getHttpServer())
      [VERBS[route.method]!](url)
      .set('x-test-claims', JSON.stringify(claims));

  it('finds them: the admin controllers, the key reveal and the crypto settings among them', () => {
    expect(adminRoutes.length).toBeGreaterThan(100);
    expect(adminRoutes.every((route) => VERBS[route.method])).toBe(true);
    const names = adminRoutes.map((route) => `${VERBS[route.method]} ${route.path}`);
    expect(names).toEqual(
      expect.arrayContaining([
        'get /v1/admin/services/11111111-1111-4111-8111-111111111111/reveal-key',
        'post /v1/admin/services/11111111-1111-4111-8111-111111111111/regenerate-key',
        'put /v1/admin/crypto/settings',
        'post /v1/admin/crypto/poll',
        'get /v1/admin/export/11111111-1111-4111-8111-111111111111',
      ]),
    );
  });

  it('every route under /v1/admin asks for the admin role behind both guards', () => {
    const under = routes.filter((route) => /^\/v1\/admin(\/|$)/i.test(route.path));
    expect(under.length).toBeGreaterThan(0);
    for (const route of under) {
      const where = `${route.controller.name}.${route.handler}`;
      expect({ where, roles: route.roles }).toEqual({ where, roles: ['admin'] });
      const guards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, route.controller) ?? [];
      expect({ where, guards }).toEqual({ where, guards: [JwtAuthGuard, RolesGuard] });
    }
    // And nothing asks for it from anywhere else, but the one route the admin
    // product form calls outside /v1/admin: the same two guards, on the handler.
    const elsewhere = adminRoutes.filter((route) => !under.includes(route));
    expect(elsewhere.map((route) => `${VERBS[route.method]} ${route.path}`)).toEqual([
      'post /v1/assistant/generate-features',
    ]);
    for (const route of elsewhere) {
      const guards: unknown[] = [
        ...(Reflect.getMetadata(GUARDS_METADATA, route.controller) ?? []),
        ...(Reflect.getMetadata(GUARDS_METADATA, route.controller.prototype[route.handler]) ?? []),
      ];
      expect(guards).toEqual([JwtAuthGuard, RolesGuard]);
    }
  });

  it('refuses an organisation admin and the demo manager on every one, however the path is spelt', async () => {
    const let_in: string[] = [];
    for (const route of adminRoutes) {
      for (const url of spellings(route.path)) {
        for (const [who, claims] of [
          ['org admin', ORG_ADMIN],
          ['demo manager', DEMO_MANAGER],
          ['demo manager with the claim', { ...DEMO_MANAGER, platform_role: 'superadmin' }],
        ] as const) {
          const res = await call(route, url, claims);
          if (res.status !== 403)
            let_in.push(`${who}: ${VERBS[route.method]} ${url} → ${res.status}`);
        }
      }
    }
    expect(let_in).toEqual([]);
  }, 120_000);

  it('lets the platform operator through the guard on every one', async () => {
    const refused: string[] = [];
    for (const route of adminRoutes) {
      const res = await call(route, route.path, OPERATOR);
      if (res.status === 403 || res.status === 401) {
        refused.push(`${VERBS[route.method]} ${route.path} → ${res.status}`);
      }
    }
    expect(refused).toEqual([]);
  }, 120_000);
});
