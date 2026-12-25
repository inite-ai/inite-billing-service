import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  INestApplication,
  Logger,
  NotFoundException,
  Post,
} from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { IsString } from 'class-validator';
import * as request from 'supertest';
import { ProblemDetailsFilter } from '../src/common/problem/problem.filter';
import {
  ProblemSettingsService,
  parseProblemSettings,
} from '../src/common/problem/problem-settings.service';
import { ProblemValidationPipe } from '../src/common/problem/validation';

/**
 * PROBLEM_LEGACY_MEMBERS: the three members errors had before they were
 * problem documents (`statusCode`, `message`, `error`) can be switched off
 * at runtime and back on.
 *
 * What must hold:
 *  - on (the default) is byte for byte what the service answered before the
 *    switch existed;
 *  - off takes out those three and nothing else: a caller that branches on
 *    `code`, `reason`, `required`, `available` reads the same values;
 *  - the paths of another protocol do not change with the switch;
 *  - nothing about the switch can fail or delay an error: a store that is
 *    down, or a setting that is garbage, is `on`.
 */
class Dto {
  @IsString()
  name!: string;
}

@Controller()
class ProbeController {
  @Get('v1/probe/missing')
  missing() {
    throw new NotFoundException('Price not found');
  }

  @Get('v1/probe/denied')
  denied() {
    throw new ForbiddenException({
      statusCode: 403,
      error: 'access_policy_denied',
      message: 'This route is not for this kind of credential',
      reason: 'principal_kind',
    });
  }

  @Get('v1/probe/credits')
  credits() {
    throw new HttpException(
      { code: 'INSUFFICIENT_CREDITS', message: 'Not enough credits', required: 8, available: 3 },
      402,
    );
  }

  @Get('v1/probe/boom')
  boom() {
    throw new Error('connect ECONNREFUSED 10.0.0.7:5432');
  }

  @Post('v1/probe/validate')
  validate(@Body() _body: Dto) {
    return {};
  }

  @Get('webhooks/probe')
  webhook() {
    throw new ForbiddenException('bad signature');
  }

  @Get('v1/x402/probe')
  x402() {
    throw new NotFoundException('No such session');
  }
}

describe('PROBLEM_LEGACY_MEMBERS', () => {
  let app: INestApplication;
  let legacy: () => boolean;

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const moduleRef = await Test.createTestingModule({
      controllers: [ProbeController],
      providers: [
        { provide: APP_FILTER, useClass: ProblemDetailsFilter },
        { provide: ProblemSettingsService, useValue: { legacyMembers: () => legacy() } },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ProblemValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
  });

  beforeEach(() => (legacy = () => true));
  afterAll(async () => {
    jest.restoreAllMocks();
    await app.close();
  });

  const get = (path: string) => request(app.getHttpServer()).get(path);

  it('on: the old members are beside the problem’s', async () => {
    const res = await get('/v1/probe/missing').expect(404);
    expect(res.body).toMatchObject({
      status: 404,
      detail: 'Price not found',
      code: 'not_found',
      statusCode: 404,
      message: 'Price not found',
      error: 'Not Found',
    });
  });

  it('off: statusCode, message and error are gone, the problem is whole', async () => {
    legacy = () => false;
    const res = await get('/v1/probe/missing').expect(404);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(Object.keys(res.body).sort()).toEqual(
      ['code', 'detail', 'instance', 'status', 'title', 'type'].sort(),
    );
    expect(res.body).toMatchObject({ status: 404, detail: 'Price not found', code: 'not_found' });
    expect(res.headers['x-request-id']).toBe(res.body.instance.replace('urn:uuid:', ''));
  });

  it('off: the word that was in error is still the code, and reason stays', async () => {
    legacy = () => false;
    const res = await get('/v1/probe/denied').expect(403);
    expect(res.body).toMatchObject({ code: 'access_policy_denied', reason: 'principal_kind' });
    expect(res.body.detail).toBe('This route is not for this kind of credential');
    for (const member of ['statusCode', 'message', 'error'])
      expect(res.body).not.toHaveProperty(member);
  });

  it('off: a refusal keeps its own code and numbers', async () => {
    legacy = () => false;
    const res = await get('/v1/probe/credits').expect(402);
    expect(res.body).toMatchObject({
      code: 'INSUFFICIENT_CREDITS',
      required: 8,
      available: 3,
      detail: 'Not enough credits',
      status: 402,
    });
    expect(res.body).not.toHaveProperty('message');
  });

  it('off: a failed validation names its fields in errors, each with its sentence', async () => {
    legacy = () => false;
    const res = await request(app.getHttpServer())
      .post('/v1/probe/validate')
      .send({ name: 7 })
      .expect(400);
    // The sentence `message` listed is beside its field: nothing is lost.
    expect(res.body).toMatchObject({
      code: 'validation_failed',
      errors: [{ field: 'name', detail: 'name must be a string' }],
    });
    for (const member of ['statusCode', 'message', 'error'])
      expect(res.body).not.toHaveProperty(member);
  });

  it('off: a 5xx says as little as before', async () => {
    legacy = () => false;
    const res = await get('/v1/probe/boom').expect(500);
    expect(res.body.code).toBe('internal_error');
    expect(res.text).not.toContain('ECONNREFUSED');
    expect(res.body).not.toHaveProperty('message');
    expect(res.body).not.toHaveProperty('statusCode');
  });

  it('another protocol’s paths answer the same in both modes', async () => {
    for (const path of ['/webhooks/probe', '/v1/x402/probe']) {
      legacy = () => true;
      const on = await get(path);
      legacy = () => false;
      const off = await get(path);
      expect(off.status).toBe(on.status);
      expect(off.headers['content-type']).toBe(on.headers['content-type']);
      expect(off.headers['content-type']).toMatch(/^application\/json/);
      expect(off.body).toEqual(on.body);
      expect(off.body).toHaveProperty('statusCode');
      expect(off.body).toHaveProperty('message');
    }
  });

  it('a setting that throws is on: the error is still answered, with every member', async () => {
    legacy = () => {
      throw new Error('store went away');
    };
    const res = await get('/v1/probe/missing').expect(404);
    expect(res.body).toMatchObject({ statusCode: 404, message: 'Price not found' });
  });
});

describe('ProblemSettingsService', () => {
  const storeOf = (initial: string | null = null) => {
    let value = initial;
    return {
      get: jest.fn(async () => value),
      set: jest.fn(async (_key: string, next: string) => {
        value = next;
      }),
    };
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockImplementation());
  afterEach(() => jest.restoreAllMocks());

  it('is on until told otherwise, and for anything malformed', () => {
    expect(parseProblemSettings(null).legacyMembers).toBe('on');
    for (const raw of [
      '',
      'not json',
      '[]',
      '{"legacyMembers":"maybe"}',
      '{"legacyMembers":false}',
    ]) {
      expect(parseProblemSettings(raw).legacyMembers).toBe('on');
    }
    expect(parseProblemSettings('{"legacyMembers":"off"}').legacyMembers).toBe('off');
  });

  it('answers at once, on, before anything was read', () => {
    const store = {
      get: jest.fn(() => new Promise<string | null>(() => undefined)),
      set: jest.fn(),
    };
    const service = new ProblemSettingsService(store as any);
    expect(service.legacyMembers()).toBe(true);
    // Asked once, however many errors are answered meanwhile.
    service.legacyMembers();
    service.legacyMembers();
    expect(store.get).toHaveBeenCalledTimes(1);
  });

  it('picks up off from the store, in the background', async () => {
    const service = new ProblemSettingsService(storeOf('{"legacyMembers":"off"}') as any);
    service.onModuleInit();
    await settle();
    expect(service.legacyMembers()).toBe(false);
  });

  it('a change takes effect in this process at once and is stored for the others', async () => {
    const store = storeOf();
    const service = new ProblemSettingsService(store as any);
    await service.update({ legacyMembers: 'off' });
    expect(service.legacyMembers()).toBe(false);
    expect(JSON.parse(store.set.mock.calls[0][1])).toMatchObject({ legacyMembers: 'off' });
    await service.update({ legacyMembers: 'on' });
    expect(service.legacyMembers()).toBe(true);
    expect((await service.current()).legacyMembers).toBe('on');
  });

  it('refuses a value that is not on or off, and stores nothing', async () => {
    const store = storeOf();
    const service = new ProblemSettingsService(store as any);
    await expect(service.update({ legacyMembers: 'maybe' })).rejects.toThrow(/on, off/);
    await expect(service.update({})).rejects.toThrow(/on, off/);
    expect(store.set).not.toHaveBeenCalled();
  });

  it('a store that cannot be read leaves the last value in force', async () => {
    const store = storeOf();
    const service = new ProblemSettingsService(store as any);
    await service.update({ legacyMembers: 'off' });
    store.get.mockRejectedValue(new Error('redis down'));
    expect((await service.current()).legacyMembers).toBe('off');
    expect(service.legacyMembers()).toBe(false);
  });
});
