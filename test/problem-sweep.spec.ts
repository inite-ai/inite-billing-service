import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  INestApplication,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { PROBLEM_BASE, isProblemCode } from '../src/common/problem/problem-catalogue';
import { ProblemDetailsFilter, isProtocolPath } from '../src/common/problem/problem.filter';
import { ProblemSettingsService } from '../src/common/problem/problem-settings.service';
import { ProblemValidationPipe } from '../src/common/problem/validation';
import { controllersOf, routesOf, type RouteRecord } from './support/route-inventory';

/**
 * Every REST route, every way it can refuse.
 *
 * The routes are the ones the access-policy tests read (`routesOf(AppModule)`):
 * the real controllers, with their real paths, pipes and route-bound filters.
 * No database and no Redis: every guard is replaced by one that refuses or
 * admits as the request asks, and every service by one whose every method
 * throws an error with a secret in it. Each route is then called four ways:
 *
 *   refused 401 · refused 403 · admitted with an empty request · admitted
 *   with a body no DTO knows
 *
 * and whatever comes back with a 4xx or 5xx has to be either
 *
 *  - a problem document: `application/problem+json`, the members of RFC 9457,
 *    a `code` from the closed list, the `statusCode` the response always had
 *    (or, swept a second time with PROBLEM_LEGACY_MEMBERS off, none of
 *    `statusCode`, `message`, `error`), and nothing of the secret; or
 *  - an answer from a path another protocol owns (`isProtocolPath`): plain
 *    JSON as before, with none of the problem members, nothing of the
 *    secret either, and the same answer whichever way the switch stands.
 *
 * A route added tomorrow is swept without anybody remembering to.
 */
const SECRET = 'SWEEP-SECRET postgresql://billing:hunter2@10.0.0.7:5432';
const MODE = 'x-sweep';

class SweepGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const mode = req.headers[MODE];
    if (mode === '401') throw new UnauthorizedException('No credential');
    if (mode === '403') throw new ForbiddenException('Not allowed');
    req.user = {
      userId: '11111111-1111-4111-8111-111111111111',
      roles: ['admin'],
      isService: false,
      scopes: [],
      audience: [],
    };
    return true;
  }
}

/** Names Nest, promises and jest look for on any object; a provider has none of them. */
const INERT = new Set([
  'then',
  'catch',
  'onModuleInit',
  'onModuleDestroy',
  'onApplicationBootstrap',
  'onApplicationShutdown',
  'beforeApplicationShutdown',
  'asymmetricMatch',
  'toJSON',
  'constructor',
]);

/** A provider whose every method throws: what a database that went away looks like. */
function failing(): unknown {
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (typeof prop === 'symbol' || INERT.has(prop)) return undefined;
        return () => {
          throw new Error(SECRET);
        };
      },
    },
  );
}

const UUID = '22222222-2222-4222-8222-222222222222';
const urlOf = (route: RouteRecord) =>
  route.path.replace(/:[A-Za-z0-9_]+/g, UUID).replace(/\*/g, 'x');
const methodOf = (route: RouteRecord) =>
  (route.method === 'ALL' ? 'POST' : route.method).toLowerCase() as
    'get' | 'post' | 'put' | 'patch' | 'delete';

const PROBLEM_MEMBERS = ['type', 'title', 'status', 'detail', 'instance', 'code'];

type Kind = 'problem' | 'protocol';

/** What is wrong with an error response, or null. */
function fault(path: string, res: request.Response, legacy: boolean): string | null {
  const text = res.text ?? '';
  if (text.includes('SWEEP-SECRET') || text.includes('hunter2')) return 'leaks the error';
  const type = String(res.headers['content-type'] ?? '');
  if (isProtocolPath(path)) {
    if (type.startsWith('application/problem+json')) return 'a protocol path answered a problem';
    const body = res.body ?? {};
    // JSON-RPC's own `error.code` is inside `error`, not a member of the body.
    const added = PROBLEM_MEMBERS.filter((m) => m !== 'code' && m in body);
    if (added.length) return `a protocol path grew ${added.join(', ')}`;
    return null;
  }
  if (!type.startsWith('application/problem+json')) return `content type ${type || 'none'}`;
  const body = res.body;
  if (body.type !== `${PROBLEM_BASE}${isProblemCode(body.code) ? body.code : '?'}`) {
    return `type ${body.type} for code ${body.code}`;
  }
  if (typeof body.title !== 'string' || !body.title) return 'no title';
  if (body.status !== res.status) return `status member ${body.status}`;
  if (typeof body.detail !== 'string' || !body.detail) return 'no detail';
  if (!/^urn:uuid:[0-9a-f-]{36}$/.test(body.instance)) return 'no instance';
  if (!isProblemCode(body.code)) return `code ${body.code} is not in the list`;
  if (!legacy) {
    const left = ['statusCode', 'message', 'error'].filter((m) => m in body);
    return left.length ? `still carries ${left.join(', ')}` : null;
  }
  if (body.statusCode !== undefined && body.statusCode !== res.status) {
    return `statusCode ${body.statusCode}`;
  }
  if (body.message === undefined && body.statusCode !== undefined) return 'message is gone';
  return null;
}

describe('every REST route answers its errors as a problem, or is another protocol’s', () => {
  let app: INestApplication;
  const routes = routesOf(AppModule);
  const seen = new Map<string, Map<number, Kind>>();
  const faults: string[] = [];
  /** PROBLEM_LEGACY_MEMBERS, as the filter is told it. */
  let legacy = true;
  /** What each protocol path answered with the members on: status, type, body's keys. */
  const protocolAnswers = new Map<string, string>();

  async function call(route: RouteRecord, mode: string, body?: object) {
    const path = urlOf(route);
    let req = request(app.getHttpServer())[methodOf(route)](path).set(MODE, mode);
    if (body) req = req.send(body);
    const res = await req;
    if (res.status < 400) return;
    const problem = fault(path, res, legacy);
    const tag = `${route.key} [${mode}${body ? '+body' : ''}${legacy ? '' : ', legacy off'}]`;
    if (problem) faults.push(`${tag} ${res.status}: ${problem}`);
    if (isProtocolPath(path)) {
      const answer = `${res.status} ${res.headers['content-type']} ${Object.keys(res.body ?? {}).sort()}`;
      const key = `${route.key} ${mode} ${body ? 'body' : ''}`;
      if (legacy) protocolAnswers.set(key, answer);
      else if (protocolAnswers.get(key) !== answer) {
        faults.push(`${tag}: a protocol path changed with the switch: ${answer}`);
      }
    }
    const kinds = seen.get(route.key) ?? new Map<number, Kind>();
    kinds.set(res.status, isProtocolPath(path) ? 'protocol' : 'problem');
    seen.set(route.key, kinds);
  }

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const guards = new Set<any>();
    const GUARDS = '__guards__';
    const controllers = controllersOf(AppModule);
    for (const controller of controllers as any[]) {
      for (const g of Reflect.getMetadata(GUARDS, controller) ?? []) guards.add(g);
      for (const name of Object.getOwnPropertyNames(controller.prototype)) {
        const handler = Object.getOwnPropertyDescriptor(controller.prototype, name)?.value;
        if (typeof handler !== 'function') continue;
        for (const g of Reflect.getMetadata(GUARDS, handler) ?? []) guards.add(g);
      }
    }
    let builder = Test.createTestingModule({
      controllers: controllers as any[],
      providers: [
        { provide: APP_FILTER, useClass: ProblemDetailsFilter },
        { provide: ProblemSettingsService, useValue: { legacyMembers: () => legacy } },
        {
          provide: ConfigService,
          useValue: { get: () => undefined, getOrThrow: () => 'https://billing.test' },
        },
      ],
    });
    for (const guard of guards) builder = builder.overrideGuard(guard).useValue(new SweepGuard());
    const moduleRef = await builder.useMocker(() => failing()).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ProblemValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();

    for (legacy of [true, false]) {
      for (const route of routes) {
        await call(route, '401');
        await call(route, '403');
        await call(route, 'pass');
        if (route.method !== 'GET')
          await call(route, 'pass', { __no_such_field__: 'SWEEP-SECRET' });
      }
    }
  }, 240_000);

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close();
  });

  it('sweeps every route the application registers', () => {
    expect(routes.length).toBeGreaterThan(250);
  });

  it('finds nothing wrong with any error response', () => {
    expect(faults).toEqual([]);
  });

  it('got an error out of every route but the ones with no guard and nothing to fail', () => {
    expect(routes.filter((r) => !seen.has(r.key)).map((r) => r.key)).toEqual([
      'GET /.well-known/oauth-protected-resource/mcp',
      'GET /.well-known/oauth-protected-resource/mcp/s/:slug',
      'GET /.well-known/oauth-protected-resource/mcp/wallet',
      'GET /health',
    ]);
  });

  it('the metadata of a slug that cannot be one is the 404 it always was', async () => {
    const res = await request(app.getHttpServer())
      .get('/.well-known/oauth-protected-resource/mcp/s/Not%20A%20Slug')
      .expect(404);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.body).toEqual({ error: 'not_found' });
  });

  it('saw the refusals, a failed validation and a failing service as problems', () => {
    const statuses = new Map<number, number>();
    for (const [key, kinds] of seen) {
      const route = routes.find((r) => r.key === key)!;
      if (isProtocolPath(urlOf(route))) continue;
      for (const status of kinds.keys()) statuses.set(status, (statuses.get(status) ?? 0) + 1);
    }
    expect(statuses.get(401)).toBeGreaterThan(200);
    expect(statuses.get(403)).toBeGreaterThan(200);
    expect(statuses.get(400)).toBeGreaterThan(40);
    expect(statuses.get(500)).toBeGreaterThan(150);
  });

  it('the routes left to another protocol are exactly these', () => {
    const protocol = routes
      .filter((r) => isProtocolPath(urlOf(r)))
      .map((r) => r.key)
      .sort();
    expect(protocol).toEqual(
      [
        'ALL /mcp',
        'ALL /mcp/s/:slug',
        'ALL /mcp/wallet',
        'GET /.well-known/oauth-protected-resource/mcp',
        'GET /.well-known/oauth-protected-resource/mcp/s/:slug',
        'GET /.well-known/oauth-protected-resource/mcp/wallet',
        'GET /mcp/s/:slug/did.json',
        'GET /v1/x402/sessions/:id',
        'POST /v1/notifications/webhooks/resend',
        'POST /v1/x402/sessions/:id',
        'POST /webhooks/:railPath',
      ].sort(),
    );
  });
});
