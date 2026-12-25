import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  HttpStatus,
  INestApplication,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Post,
  ServiceUnavailableException,
  UnauthorizedException,
  UseFilters,
} from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ThrottlerException } from '@nestjs/throttler';
import { IsEmail, IsInt, IsString, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import * as request from 'supertest';
import {
  ACCESS_POLICY_DENIED,
  ACCESS_POLICY_UNAVAILABLE,
} from '../src/access/access-policy.interceptor';
import { DEMO_READ_ONLY, demoRefusal } from '../src/auth/demo-session';
import { CommitmentError } from '../src/commitments/commitment-policy';
import { HOLD_ERRORS } from '../src/credits/credit-holds.service';
import { McpChallengeFilter } from '../src/mcp/mcp-resource';
import { publicApiValidation } from '../src/common/pipes/public-api-validation.pipe';
import {
  PROBLEM_BASE,
  PROBLEM_TYPES,
  isProblemCode,
  problemCodeFor,
} from '../src/common/problem/problem-catalogue';
import { describeException, problemDocument } from '../src/common/problem/problem';
import { ProblemDetailsFilter, isProtocolPath } from '../src/common/problem/problem.filter';
import {
  ProblemValidationPipe,
  ValidationFailedException,
  failedFields,
} from '../src/common/problem/validation';

/**
 * Errors as RFC 9457 problem documents.
 *
 * Before this, an error left as `{ statusCode, message, error }` in plain
 * JSON, and the refusals that carried a word of their own each kept it in a
 * different member. Now every error of the REST API is a problem document,
 * and each of these has to hold:
 *
 *  - the members a caller already reads are still there with the same values;
 *  - `code` is from the closed list, and equals the word a refusal carried;
 *  - a 5xx says nothing of what failed: that is in the log, under the id in
 *    `instance`;
 *  - a failed validation names fields, never what was sent in them;
 *  - the MCP endpoints, provider webhooks, x402 and the OAuth metadata answer
 *    as they did.
 */
const SECRET = 'connect ECONNREFUSED 10.0.0.7:5432 password=hunter2';

class LineDto {
  @IsInt()
  price!: number;
}

class OrderDto {
  @IsEmail()
  email!: string;

  @IsString()
  name!: string;

  @ValidateNested({ each: true })
  @Type(() => LineDto)
  items!: LineDto[];
}

@Controller()
class ProbeController {
  @Get('v1/probe/not-found')
  notFound() {
    throw new NotFoundException('Price not found');
  }

  @Get('v1/probe/plain')
  plain() {
    throw new HttpException('Nothing to sell', HttpStatus.UNPROCESSABLE_ENTITY);
  }

  @Get('v1/probe/crash')
  crash() {
    throw new Error(SECRET);
  }

  @Get('v1/probe/declared-500')
  declared() {
    throw new InternalServerErrorException(SECRET);
  }

  @Get('v1/probe/policy-denied')
  policyDenied() {
    throw new ForbiddenException({
      statusCode: 403,
      error: ACCESS_POLICY_DENIED,
      message: 'This credential is not accepted on this route',
      reason: 'audience',
    });
  }

  @Get('v1/probe/policy-unavailable')
  policyUnavailable() {
    throw new ServiceUnavailableException({
      statusCode: 503,
      error: ACCESS_POLICY_UNAVAILABLE,
      message: 'Access to this route could not be checked; try again',
    });
  }

  @Get('v1/probe/demo')
  demo() {
    throw demoRefusal();
  }

  @Get('v1/probe/insufficient')
  insufficient() {
    throw new HttpException(
      {
        statusCode: HttpStatus.PAYMENT_REQUIRED,
        code: HOLD_ERRORS.INSUFFICIENT_CREDITS,
        message: 'Insufficient credits',
        required: 5,
        available: 2,
      },
      HttpStatus.PAYMENT_REQUIRED,
    );
  }

  @Get('v1/probe/hold-bare')
  holdBare() {
    throw new ConflictException({ code: HOLD_ERRORS.HOLD_IN_PROGRESS });
  }

  @Get('v1/probe/commitment')
  commitment() {
    throw new CommitmentError('not_found', 'No such commitment');
  }

  @Get('v1/probe/action')
  action() {
    throw new ConflictException({
      message: 'Action is executed',
      status: 'executed',
      actionStatus: 'executed',
    });
  }

  @Get('v1/probe/throttled')
  throttled() {
    throw new ThrottlerException();
  }

  @Get('v1/probe/teapot')
  teapot() {
    throw new HttpException('Short and stout', 418);
  }

  @Get('v1/probe/unknown-code')
  unknownCode() {
    throw new BadRequestException({ statusCode: 400, code: 'some_new_word', message: 'No' });
  }

  @Post('v1/probe/validate')
  validate(@Body() _dto: OrderDto) {
    return { ok: true };
  }

  @Post('v1/probe/validate-public')
  validatePublic(@Body(publicApiValidation()) _dto: OrderDto) {
    return { ok: true };
  }

  // The paths another protocol owns.
  @Get('mcp')
  @UseFilters(McpChallengeFilter)
  mcp() {
    throw new UnauthorizedException('This token was not issued for INITE billing');
  }

  @Get('mcp/s/shop')
  gateway() {
    throw new ForbiddenException('No');
  }

  @Post('webhooks/stripe')
  webhook() {
    throw new ForbiddenException('Invalid signature');
  }

  @Post('v1/notifications/webhooks/resend')
  mailWebhook() {
    throw new UnauthorizedException('Missing signature headers');
  }

  @Get('v1/x402/sessions/x')
  x402() {
    throw new BadRequestException('Validation failed (uuid is expected)');
  }

  @Get('.well-known/oauth-protected-resource/mcp/s/x')
  metadata() {
    throw new NotFoundException();
  }
}

const env: Record<string, string> = { FRONTEND_URL: 'https://billing.test' };

describe('errors as problem documents', () => {
  let app: INestApplication;
  let logged: jest.SpyInstance;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ProbeController],
      providers: [
        { provide: APP_FILTER, useClass: ProblemDetailsFilter },
        { provide: ConfigService, useValue: { get: (key: string) => env[key] } },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ProblemValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
  });

  beforeEach(() => {
    logged = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => jest.restoreAllMocks());
  afterAll(() => app.close());

  const get = (path: string) => request(app.getHttpServer()).get(path);

  it('answers application/problem+json with the five members and a code', async () => {
    const res = await get('/v1/probe/not-found').expect(404);
    expect(res.headers['content-type']).toBe('application/problem+json; charset=utf-8');
    expect(res.body).toEqual({
      type: `${PROBLEM_BASE}not_found`,
      title: 'Not found',
      status: 404,
      detail: 'Price not found',
      instance: expect.stringMatching(/^urn:uuid:[0-9a-f-]{36}$/),
      code: 'not_found',
      // What Nest always sent, untouched.
      statusCode: 404,
      message: 'Price not found',
      error: 'Not Found',
    });
    expect(res.headers['x-request-id']).toBe(res.body.instance.slice('urn:uuid:'.length));
  });

  it('keeps the body of an exception thrown with a bare string', async () => {
    const res = await get('/v1/probe/plain').expect(422);
    expect(res.body).toMatchObject({
      statusCode: 422,
      message: 'Nothing to sell',
      code: 'unprocessable',
      detail: 'Nothing to sell',
    });
    expect(res.body).not.toHaveProperty('error');
  });

  it('answers a route nobody registered as a problem too', async () => {
    const res = await get('/v1/no/such/route').expect(404);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.body).toMatchObject({
      code: 'not_found',
      statusCode: 404,
      error: 'Not Found',
      message: 'Cannot GET /v1/no/such/route',
    });
  });

  it('answers a body that is not JSON as a problem, with the parser’s old members', async () => {
    const res = await request(app.getHttpServer())
      .post('/v1/probe/validate')
      .set('Content-Type', 'application/json')
      .send('{"email": ')
      .expect(400);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.body).toMatchObject({ code: 'bad_request', statusCode: 400, status: 400 });
    expect(typeof res.body.message).toBe('string');
  });

  it('uses the caller’s request id when it is a UUID, and its own otherwise', async () => {
    const id = '3f2b8c1e-7a44-4d0b-9a57-0c1f6f0c2a11';
    const kept = await get('/v1/probe/not-found').set('X-Request-Id', id);
    expect(kept.body.instance).toBe(`urn:uuid:${id}`);
    const replaced = await get('/v1/probe/not-found').set('X-Request-Id', '<script>');
    expect(replaced.body.instance).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    expect(replaced.headers['x-request-id']).not.toContain('<');
  });

  describe('a 5xx', () => {
    it('says nothing of what failed, and logs it under the request id', async () => {
      const res = await get('/v1/probe/crash').expect(500);
      expect(JSON.stringify(res.body)).not.toContain('ECONNREFUSED');
      expect(JSON.stringify(res.body)).not.toContain('hunter2');
      expect(res.body).toEqual({
        type: `${PROBLEM_BASE}internal_error`,
        title: 'Internal error',
        status: 500,
        detail: PROBLEM_TYPES.internal_error.what,
        instance: expect.any(String),
        code: 'internal_error',
        statusCode: 500,
        message: 'Internal server error',
      });
      expect(logged).toHaveBeenCalledTimes(1);
      const [line, stack] = logged.mock.calls[0];
      expect(JSON.parse(line)).toMatchObject({
        event: 'http.server_error',
        request_id: res.body.instance.slice('urn:uuid:'.length),
        method: 'GET',
        route: '/v1/probe/crash',
        status: 500,
        error_class: 'Error',
        message: SECRET,
      });
      expect(stack).toContain('ProbeController');
    });

    it('keeps a thrown 5xx’s own message where it was, and out of detail', async () => {
      const res = await get('/v1/probe/declared-500').expect(500);
      // `message` is what the route always answered; `detail` is new and generic.
      expect(res.body.message).toBe(SECRET);
      expect(res.body.detail).toBe(PROBLEM_TYPES.internal_error.what);
      expect(logged).toHaveBeenCalledTimes(1);
    });

    it('does not log a 4xx', async () => {
      await get('/v1/probe/not-found').expect(404);
      expect(logged).not.toHaveBeenCalled();
    });
  });

  describe('the words refusals already carried are the code', () => {
    it('access policy, enforce: 403 access_policy_denied', async () => {
      const res = await get('/v1/probe/policy-denied').expect(403);
      expect(res.body).toEqual({
        type: `${PROBLEM_BASE}access_policy_denied`,
        title: 'Credential not accepted on this route',
        status: 403,
        detail: 'This credential is not accepted on this route',
        instance: expect.any(String),
        code: ACCESS_POLICY_DENIED,
        statusCode: 403,
        error: ACCESS_POLICY_DENIED,
        message: 'This credential is not accepted on this route',
        reason: 'audience',
      });
    });

    it('access policy, enforce: 503 access_policy_unavailable', async () => {
      const res = await get('/v1/probe/policy-unavailable').expect(503);
      expect(res.body).toMatchObject({
        type: `${PROBLEM_BASE}access_policy_unavailable`,
        status: 503,
        code: ACCESS_POLICY_UNAVAILABLE,
        statusCode: 503,
        error: ACCESS_POLICY_UNAVAILABLE,
        message: 'Access to this route could not be checked; try again',
      });
    });

    it('a demo session: 403 demo_read_only', async () => {
      const res = await get('/v1/probe/demo').expect(403);
      expect(res.body).toMatchObject({
        code: DEMO_READ_ONLY,
        error: DEMO_READ_ONLY,
        statusCode: 403,
        message: 'A demo session is read-only',
      });
    });

    it('a hold the balance does not cover: 402 INSUFFICIENT_CREDITS with its numbers', async () => {
      const res = await get('/v1/probe/insufficient').expect(402);
      expect(res.body).toMatchObject({
        type: `${PROBLEM_BASE}INSUFFICIENT_CREDITS`,
        title: 'Insufficient credits',
        status: 402,
        code: 'INSUFFICIENT_CREDITS',
        statusCode: 402,
        message: 'Insufficient credits',
        required: 5,
        available: 2,
      });
    });

    it('a refusal that carried only a code', async () => {
      const res = await get('/v1/probe/hold-bare').expect(409);
      expect(res.body).toEqual({
        type: `${PROBLEM_BASE}HOLD_IN_PROGRESS`,
        title: 'Hold in progress',
        status: 409,
        detail: 'Hold in progress',
        instance: expect.any(String),
        code: 'HOLD_IN_PROGRESS',
      });
    });

    it('a commitment’s code, with the status the response has', async () => {
      const res = await get('/v1/probe/commitment').expect(400);
      expect(res.body).toMatchObject({
        type: `${PROBLEM_BASE}not_found`,
        status: 400,
        statusCode: 400,
        code: 'not_found',
        message: 'No such commitment',
      });
    });

    it('a code the list does not have stays the code, under the status’s type', async () => {
      const res = await get('/v1/probe/unknown-code').expect(400);
      expect(res.body).toMatchObject({
        type: `${PROBLEM_BASE}bad_request`,
        title: 'Bad request',
        code: 'some_new_word',
      });
    });

    it('status is the HTTP status; an action’s state is actionStatus', async () => {
      const res = await get('/v1/probe/action').expect(409);
      expect(res.body).toMatchObject({
        status: 409,
        actionStatus: 'executed',
        message: 'Action is executed',
        code: 'conflict',
      });
    });
  });

  it('a throttled request is rate_limited', async () => {
    const res = await get('/v1/probe/throttled').expect(429);
    expect(res.body).toMatchObject({ code: 'rate_limited', status: 429, statusCode: 429 });
  });

  it('a status with no code of its own is client_error', async () => {
    const res = await get('/v1/probe/teapot').expect(418);
    expect(res.body).toMatchObject({ code: 'client_error', status: 418, statusCode: 418 });
  });

  describe('a body that does not validate', () => {
    const bad = {
      email: 'not-an-email-SENTINEL',
      items: [{ price: 1 }, { price: 'SENTINEL-price' }],
      surprise: 'SENTINEL-extra',
    };

    it.each(['/v1/probe/validate', '/v1/probe/validate-public'])(
      '%s: validation_failed, the fields by name',
      async (path) => {
        const res = await request(app.getHttpServer()).post(path).send(bad).expect(400);
        expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
        expect(res.body).toMatchObject({
          type: `${PROBLEM_BASE}validation_failed`,
          title: 'Validation failed',
          status: 400,
          code: 'validation_failed',
          // What ValidationPipe always sent.
          statusCode: 400,
          error: 'Bad Request',
        });
        expect(Array.isArray(res.body.message)).toBe(true);
        const fields = res.body.errors.map((e: { field: string }) => e.field);
        expect(fields).toEqual(expect.arrayContaining(['email', 'name', 'items.1.price']));
        // Each field with its sentence, the one `message` listed.
        for (const entry of res.body.errors) {
          expect(Object.keys(entry)).toEqual(['field', 'detail']);
          expect(typeof entry.detail).toBe('string');
          expect(entry.detail.length).toBeGreaterThan(0);
          expect(entry.detail.length).toBeLessThanOrEqual(200);
        }
      },
    );

    it('never repeats what was sent in a field', async () => {
      const res = await request(app.getHttpServer()).post('/v1/probe/validate').send(bad);
      const { message: _message, ...added } = res.body;
      expect(JSON.stringify(added)).not.toContain('SENTINEL');
    });

    it('cuts a long list of fields and a long name', () => {
      const many = Array.from({ length: 80 }, (_, i) => ({
        property: `f${i}${'x'.repeat(200)}`,
        constraints: { isString: 'no' },
      }));
      const fields = failedFields(many);
      expect(fields).toHaveLength(50);
      expect(Math.max(...fields.map((f) => f.length))).toBe(100);
    });

    it('is the exception ValidationPipe threw, with the same response', () => {
      const e = new ValidationFailedException(['email must be an email'], ['email']);
      expect(e).toBeInstanceOf(BadRequestException);
      expect(e.getResponse()).toEqual(
        new BadRequestException(['email must be an email']).getResponse(),
      );
    });
  });

  describe('another protocol’s paths answer as before', () => {
    const untouched = (res: request.Response) => {
      expect(res.headers['content-type']).toMatch(/^application\/json/);
      for (const member of ['type', 'title', 'status', 'detail', 'instance', 'code']) {
        expect(res.body).not.toHaveProperty(member);
      }
    };

    it('the MCP endpoint’s 401 keeps its challenge and its body', async () => {
      const res = await get('/mcp').expect(401);
      expect(res.headers['www-authenticate']).toMatch(/^Bearer /);
      expect(res.body).toEqual({
        message: 'This token was not issued for INITE billing',
        error: 'Unauthorized',
        statusCode: 401,
      });
      untouched(res);
    });

    it('an MCP gateway slug', async () => {
      const res = await get('/mcp/s/shop').expect(403);
      expect(res.body).toEqual({ message: 'No', error: 'Forbidden', statusCode: 403 });
      untouched(res);
    });

    it('a payment provider’s webhook', async () => {
      const res = await request(app.getHttpServer()).post('/webhooks/stripe').expect(403);
      expect(res.body).toEqual({
        message: 'Invalid signature',
        error: 'Forbidden',
        statusCode: 403,
      });
      untouched(res);
    });

    it('the mail provider’s webhook', async () => {
      const res = await request(app.getHttpServer())
        .post('/v1/notifications/webhooks/resend')
        .expect(401);
      untouched(res);
    });

    it('x402', async () => {
      const res = await get('/v1/x402/sessions/x').expect(400);
      expect(res.body).toEqual({
        message: 'Validation failed (uuid is expected)',
        error: 'Bad Request',
        statusCode: 400,
      });
      untouched(res);
    });

    it('OAuth protected-resource metadata', async () => {
      untouched(await get('/.well-known/oauth-protected-resource/mcp/s/x').expect(404));
    });

    it('names those paths and no others', () => {
      for (const path of [
        '/mcp',
        '/mcp/wallet',
        '/mcp/s/shop',
        '/mcp/s/shop/did.json',
        '/.well-known/oauth-protected-resource/mcp',
        '/webhooks/stripe',
        '/v1/notifications/webhooks/resend',
        '/v1/x402/sessions/1',
      ]) {
        expect(isProtocolPath(path)).toBe(true);
      }
      for (const path of [
        '/v1/mcp/servers',
        '/v1/admin/mcp/servers',
        '/v1/checkout/sessions',
        '/v1/admin/services/1/webhook-secret',
        '/v1/notifications/preferences',
        '/mcpx',
        '/health/backlog',
      ]) {
        expect(isProtocolPath(path)).toBe(false);
      }
    });
  });

  describe('the list of codes is closed', () => {
    it('every status maps into it', () => {
      for (let status = 400; status < 600; status++) {
        expect(isProblemCode(problemCodeFor(status))).toBe(true);
      }
      expect(problemCodeFor(404)).toBe('not_found');
      expect(problemCodeFor(499)).toBe('client_error');
      expect(problemCodeFor(599)).toBe('internal_error');
    });

    it('has the words the service already answered with', () => {
      for (const code of [
        ACCESS_POLICY_DENIED,
        ACCESS_POLICY_UNAVAILABLE,
        DEMO_READ_ONLY,
        ...Object.values(HOLD_ERRORS),
      ]) {
        expect(isProblemCode(code)).toBe(true);
      }
    });

    it('has every code a commitment refuses with', () => {
      const sources: string[] = [];
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.name.endsWith('.ts')) sources.push(readFileSync(full, 'utf8'));
        }
      };
      walk(join(__dirname, '../src'));
      const codes = new Set<string>();
      for (const source of sources) {
        for (const match of source.matchAll(/new CommitmentError\(\s*'([^']+)'/g)) {
          codes.add(match[1]);
        }
      }
      expect(codes.size).toBeGreaterThan(8);
      expect([...codes].filter((code) => !isProblemCode(code))).toEqual([]);
    });

    it('every entry has a title and a sentence, and a 4xx or 5xx status', () => {
      for (const [code, entry] of Object.entries(PROBLEM_TYPES)) {
        expect(`${code}: ${entry.title}`.length).toBeGreaterThan(code.length + 2);
        expect(entry.what.length).toBeGreaterThan(10);
        expect(entry.status).toBeGreaterThanOrEqual(400);
        expect(entry.status).toBeLessThan(600);
      }
    });

    it('the page lists every code', () => {
      const page = readFileSync(join(__dirname, '../docs/problems.md'), 'utf8');
      const rendered = readFileSync(
        join(__dirname, '../frontend/app/docs/problems/page.mdx'),
        'utf8',
      );
      for (const code of Object.keys(PROBLEM_TYPES)) {
        expect(page).toContain(`\`${code}\``);
        expect(rendered).toContain(`\`${code}\``);
      }
    });
  });

  describe('the document itself', () => {
    it('an old member never replaces a problem member, except a code', () => {
      const exception = new ConflictException({
        type: 'x',
        title: 'x',
        status: 'x',
        detail: 'x',
        instance: 'x',
        code: 'HOLD_SETTLED',
        message: 'Settled',
      });
      const doc = problemDocument(exception, describeException(exception)!, 'urn:uuid:1');
      expect(doc).toEqual({
        type: `${PROBLEM_BASE}HOLD_SETTLED`,
        title: 'Hold settled',
        status: 409,
        detail: 'Settled',
        instance: 'urn:uuid:1',
        code: 'HOLD_SETTLED',
        message: 'Settled',
      });
    });

    it('leaves a response that is not an object to Nest', () => {
      expect(describeException(new HttpException(['a', 'b'] as any, 400))).toBeNull();
    });

    it('takes the status of an error that has one, as Nest does', () => {
      const tooLarge = Object.assign(new Error('request entity too large'), { statusCode: 413 });
      const described = describeException(tooLarge)!;
      expect(described).toEqual({
        status: 413,
        legacy: { statusCode: 413, message: 'request entity too large' },
      });
      expect(problemDocument(tooLarge, described).code).toBe('payload_too_large');
    });
  });
});
