import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  INestApplication,
  Injectable,
  Param,
  Post,
  NotFoundException,
  UnauthorizedException,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { Roles } from '../src/auth/decorators/roles.decorator';
import { refuseDemoWrite } from '../src/auth/demo-session';
import { RolesGuard } from '../src/auth/guards/roles.guard';
import { ServiceAuthGuard } from '../src/auth/guards/service-auth.guard';
import { sessionTokenRefused } from '../src/auth/session-token';
import { Access, Operator } from '../src/common/access-policy';
import { ProblemDetailsFilter } from '../src/common/problem/problem.filter';
import { requestContextMiddleware } from '../src/common/request-context';
import { PrismaService } from '../src/common/services/prisma.service';
import { McpChallengeFilter } from '../src/mcp/mcp-resource';
import {
  AdminActionInterceptor,
  AdminActionSubject,
  plainValue,
} from '../src/security-events/admin-action.interceptor';
import type { SecurityEventRecord } from '../src/security-events/catalogue';
import { connectSecurityEventSinks, resetSecurityEventSinks } from '../src/security-events/emit';

/**
 * The security events of a request, over HTTP, with the real filter, guards,
 * interceptor and request-context middleware. No database: the table is
 * replaced by a list, the log line is read from stdout.
 *
 * - A 401 or 403 produces one row and one `stream: "security_event"` line,
 *   with the route's pattern, the principal's kind and the reason.
 * - A rejected `x-api-key` produces `service_key.rejected` and not a second
 *   row; neither the row nor the line holds the key.
 * - A write on an operator route produces `admin.action`.
 * - Every response carries `X-Request-Id`, and the row carries the same id.
 */
const OPERATOR = {
  userId: 'did:inite:operator-1',
  roles: ['admin'],
  platformRole: 'superadmin',
  audience: ['billing-frontend'],
};
const PERSON = { userId: 'did:inite:person-1', roles: ['user'], audience: ['billing-frontend'] };
const DEMO = { ...PERSON, userId: 'did:inite:demo-1', demo: true };
const AGENT_TOKEN = {
  ...PERSON,
  actor: 'did:web:agent.example',
  actorClientId: 'dcr_agent',
  audience: ['https://billing.example/mcp'],
};
const USERS: Record<string, object> = {
  operator: OPERATOR,
  person: PERSON,
  demo: DEMO,
  agent: AGENT_TOKEN,
};

/** Stands in for the JWT strategy: the bearer names one of the users above. */
@Injectable()
class FakeTokenGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const name = String(req.headers.authorization ?? '').replace('Bearer ', '');
    const user = USERS[name] as Record<string, any> | undefined;
    if (!user) throw new UnauthorizedException('Authentication required');
    req.user = user;
    // What JwtAuthGuard does after the strategy, with the real refusals.
    if (user.actor) throw sessionTokenRefused('acts_for_person');
    refuseDemoWrite(user, req);
    return true;
  }
}

@Controller('v1/admin/things')
@UseGuards(FakeTokenGuard, RolesGuard)
@Access(Operator())
@Roles('admin')
class AdminThingsController {
  @Get()
  list() {
    return [];
  }

  @Post(':id/rename')
  rename(@Param('id') id: string) {
    if (id === 'missing') throw new NotFoundException('No such thing');
    return { id };
  }

  @Post('adjust')
  @AdminActionSubject(({ body }) => ({
    targetType: 'user',
    targetId: typeof body?.userId === 'string' ? body.userId : null,
    details: { amount: plainValue(body?.amount) },
  }))
  adjust(@Body() body: { userId?: string }) {
    if (body?.userId === 'nobody') throw new NotFoundException('No such customer');
    return { ok: true };
  }

  @Post('broken')
  @AdminActionSubject(() => {
    throw new Error('subject could not be read');
  })
  broken() {
    return { ok: true };
  }
}

@Controller('v1/probe')
class ProbeController {
  @Get('open')
  open() {
    return { ok: true };
  }

  @Post('write')
  @UseGuards(FakeTokenGuard)
  write() {
    return { ok: true };
  }

  @Get('service/:id')
  @UseGuards(ServiceAuthGuard)
  service() {
    return { ok: true };
  }

  @Get('mcp')
  @UseGuards(FakeTokenGuard)
  @UseFilters(new McpChallengeFilter({ get: () => 'https://billing.example' } as any))
  mcp() {
    return { ok: true };
  }
}

const SECRET_KEY = 'sk_0123456789abcdef0123456789abcdef0123456789abcdef';

describe('security events over HTTP', () => {
  let app: INestApplication;
  let rows: SecurityEventRecord[];
  let stdout: jest.SpyInstance;
  const prisma = {
    service: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.apiKey === 'sk_inactive'
          ? { id: 'svc-off', code: 'atlas', isActive: false }
          : where.apiKey === 'sk_good'
            ? { id: 'svc-on', code: 'brain', isActive: true }
            : null,
      ),
    },
  };

  const lines = (): any[] =>
    stdout.mock.calls
      .map(([chunk]) => String(chunk))
      .filter((chunk) => chunk.includes('"stream":"security_event"'))
      .map((chunk) => JSON.parse(chunk));

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AdminThingsController, ProbeController],
      providers: [
        FakeTokenGuard,
        RolesGuard,
        ServiceAuthGuard,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: () => undefined } },
        { provide: APP_FILTER, useClass: ProblemDetailsFilter },
        { provide: APP_INTERCEPTOR, useClass: AdminActionInterceptor },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.use(requestContextMiddleware);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    resetSecurityEventSinks();
  });

  beforeEach(() => {
    rows = [];
    resetSecurityEventSinks();
    connectSecurityEventSinks({
      persist: async (record) => {
        rows.push(record);
      },
    });
    stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => stdout.mockRestore());

  const http = () => request(app.getHttpServer());

  it('a missing credential is one access.refused row and one stdout line', async () => {
    const res = await http().post('/v1/admin/things/7/rename').expect(401);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event: 'access.refused',
      outcome: 'refused',
      reason: 'unauthenticated',
      actorKind: 'anonymous',
      route: 'POST /v1/admin/things/:id/rename',
      requestId: res.headers['x-request-id'],
      details: { status: 401 },
    });
    expect(rows[0].ipNet).toMatch(/\/(24|64)$/);

    const [line] = lines();
    expect(lines()).toHaveLength(1);
    expect(line).toMatchObject({
      stream: 'security_event',
      event: 'access.refused',
      route: 'POST /v1/admin/things/:id/rename',
      requestId: res.headers['x-request-id'],
    });
    expect(typeof line.ts).toBe('string');
  });

  it('RolesGuard refusing a person who is no operator says who and why', async () => {
    await http().get('/v1/admin/things').set('Authorization', 'Bearer person').expect(403);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event: 'access.refused',
      reason: 'role_required',
      actorKind: 'person',
      actorUserId: PERSON.userId,
      audience: 'billing-frontend',
      route: 'GET /v1/admin/things',
      details: { status: 403 },
    });
  });

  it('a token an agent holds for a person is refused as acts_for_person, with the client', async () => {
    await http().post('/v1/probe/write').set('Authorization', 'Bearer agent').expect(403);

    expect(rows[0]).toMatchObject({
      event: 'access.refused',
      reason: 'acts_for_person',
      actorKind: 'agent',
      actorAgentId: 'did:web:agent.example',
      actorClientId: 'dcr_agent',
      clientId: 'dcr_agent',
      onBehalfOfUserId: PERSON.userId,
      actorUserId: null,
    });
  });

  it('a demo session refused a write is demo_read_only', async () => {
    await http().post('/v1/probe/write').set('Authorization', 'Bearer demo').expect(403);

    expect(rows[0]).toMatchObject({
      event: 'access.refused',
      reason: 'demo_read_only',
      actorKind: 'demo',
      route: 'POST /v1/probe/write',
    });
  });

  it('a refusal answered by the MCP challenge filter is recorded too', async () => {
    const res = await http().get('/v1/probe/mcp').expect(401);

    expect(res.headers['www-authenticate']).toContain('Bearer');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event: 'access.refused', route: 'GET /v1/probe/mcp' });
  });

  it('a wrong x-api-key is service_key.rejected, once, and the key is nowhere', async () => {
    await http().get('/v1/probe/service/1').set('x-api-key', SECRET_KEY).expect(401);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event: 'service_key.rejected',
      outcome: 'refused',
      reason: 'unknown_key',
      route: 'GET /v1/probe/service/:id',
      details: { door: 'service' },
    });
    expect((rows[0].details as any).keyRef).toMatch(/^[0-9a-f]{12}$/);
    const written = JSON.stringify(rows) + JSON.stringify(lines());
    expect(written).not.toContain(SECRET_KEY);
    expect(written).not.toContain(SECRET_KEY.slice(3, 20));
  });

  it('the key of a service switched off names the service', async () => {
    await http().get('/v1/probe/service/1').set('x-api-key', 'sk_inactive').expect(401);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event: 'service_key.rejected',
      reason: 'inactive_service',
      targetType: 'service',
      targetId: 'svc-off',
      clientId: 'atlas',
    });
  });

  it('a good key and a request with no credential needed write nothing', async () => {
    await http().get('/v1/probe/service/1').set('x-api-key', 'sk_good').expect(200);
    await http().get('/v1/probe/open').expect(200);

    expect(rows).toHaveLength(0);
    expect(lines()).toHaveLength(0);
  });

  it('a write on an operator route is admin.action with the operator, the route and the target', async () => {
    const res = await http()
      .post('/v1/admin/things/42/rename')
      .set('Authorization', 'Bearer operator')
      .expect(201);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event: 'admin.action',
      outcome: 'success',
      reason: null,
      actorKind: 'operator',
      actorUserId: OPERATOR.userId,
      route: 'POST /v1/admin/things/:id/rename',
      targetType: 'things',
      targetId: '42',
      requestId: res.headers['x-request-id'],
    });
    expect(lines()[0]).toMatchObject({ stream: 'security_event', event: 'admin.action' });
  });

  it('an action on a route with no :id names its target and what was asked, with the operator', async () => {
    await http()
      .post('/v1/admin/things/adjust')
      .set('Authorization', 'Bearer operator')
      .send({ userId: 'did:inite:person-1', amount: -25, note: 'person@example.test' })
      .expect(201);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event: 'admin.action',
      outcome: 'success',
      actorKind: 'operator',
      actorUserId: OPERATOR.userId,
      route: 'POST /v1/admin/things/adjust',
      targetType: 'user',
      targetId: 'did:inite:person-1',
      details: { amount: -25 },
    });
    // Only what the route named: nothing else of the body is written.
    expect(JSON.stringify(rows) + JSON.stringify(lines())).not.toContain('person@example.test');
  });

  it('names the target of an action that failed too', async () => {
    await http()
      .post('/v1/admin/things/adjust')
      .set('Authorization', 'Bearer operator')
      .send({ userId: 'nobody', amount: 5 })
      .expect(404);

    expect(rows[0]).toMatchObject({
      event: 'admin.action',
      outcome: 'failure',
      reason: 'http_404',
      actorUserId: OPERATOR.userId,
      targetType: 'user',
      targetId: 'nobody',
      details: { amount: 5 },
    });
  });

  it('a body of the wrong shape leaves the target empty, not the row unwritten', async () => {
    await http()
      .post('/v1/admin/things/adjust')
      .set('Authorization', 'Bearer operator')
      .send({ userId: { $gt: '' }, amount: { $gt: 0 } })
      .expect(201);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event: 'admin.action',
      actorUserId: OPERATOR.userId,
      targetType: 'user',
      targetId: null,
    });
    expect(rows[0].details ?? {}).toEqual({ amount: null });
  });

  it('a target that cannot be read does not stop the action or its row', async () => {
    await http()
      .post('/v1/admin/things/broken')
      .set('Authorization', 'Bearer operator')
      .expect(201);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event: 'admin.action',
      outcome: 'success',
      actorUserId: OPERATOR.userId,
      route: 'POST /v1/admin/things/broken',
      targetType: 'things',
      targetId: null,
    });
  });

  it('an operator action that failed is recorded as a failure with its status', async () => {
    await http()
      .post('/v1/admin/things/missing/rename')
      .set('Authorization', 'Bearer operator')
      .expect(404);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event: 'admin.action',
      outcome: 'failure',
      reason: 'http_404',
      targetId: 'missing',
    });
  });

  it('a read on an operator route is not an action', async () => {
    await http().get('/v1/admin/things').set('Authorization', 'Bearer operator').expect(200);

    expect(rows).toHaveLength(0);
  });

  it('refusals from one network on one route stop being written after ten a minute', async () => {
    for (let i = 0; i < 14; i += 1) await http().post('/v1/probe/write').expect(401);

    expect(rows).toHaveLength(10);
    expect(lines()).toHaveLength(10);
  });

  describe('X-Request-Id', () => {
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

    it('is on a success, a refusal, a problem and a route that does not exist', async () => {
      const ok = await http().get('/v1/probe/open').expect(200);
      const refused = await http().post('/v1/probe/write').expect(401);
      const missing = await http().get('/v1/nowhere').expect(404);

      for (const res of [ok, refused, missing]) expect(res.headers['x-request-id']).toMatch(UUID);
      expect(refused.body.instance).toBe(`urn:uuid:${refused.headers['x-request-id']}`);
      expect(missing.body.instance).toBe(`urn:uuid:${missing.headers['x-request-id']}`);
    });

    it('echoes a well-formed id that arrives over the internal network', async () => {
      const id = '0b0e7c1e-6f0a-4c59-9d3b-2a1f5e8c7d10';
      // supertest connects over loopback: the proxy's side of the network.
      const res = await http().get('/v1/probe/open').set('X-Request-Id', id).expect(200);

      expect(res.headers['x-request-id']).toBe(id);
    });

    it('replaces an id that is not a UUID', async () => {
      const res = await http()
        .get('/v1/probe/open')
        .set('X-Request-Id', 'x"},{"stream":"security_event"')
        .expect(200);

      expect(res.headers['x-request-id']).toMatch(UUID);
    });
  });
});
