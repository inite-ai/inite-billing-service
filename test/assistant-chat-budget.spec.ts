import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  INestApplication,
  Injectable,
  Logger,
} from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AccessStore } from '../src/access/access-store';
import { DEMO_ORG_ID } from '../src/auth/demo-session';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { AssistantBudgetAdminController } from '../src/assistant/assistant-budget-admin.controller';
import {
  ASSISTANT_BUDGET_FIELDS,
  AssistantBudgetLimits,
  AssistantBudgetSettingsService,
  DEFAULT_ASSISTANT_BUDGET,
  parseAssistantBudgetSettings,
} from '../src/assistant/assistant-budget-settings.service';
import {
  AssistantBudgetRefusal,
  AssistantBudgetService,
} from '../src/assistant/assistant-budget.service';
import { AssistantController } from '../src/assistant/assistant.controller';
import { AssistantService } from '../src/assistant/assistant.service';
import { ASSISTANT_MESSAGE_MAX_LENGTH } from '../src/assistant/dto/assistant.dto';
import { isProblemCode, PROBLEM_TYPES } from '../src/common/problem/problem-catalogue';
import { ProblemDetailsFilter } from '../src/common/problem/problem.filter';
import { ProblemValidationPipe } from '../src/common/problem/validation';

/**
 * The assistant chat's budget.
 *
 * What was wrong: POST /v1/assistant/chat calls the model at the service's
 * expense and its only limit was the throttler's, ten a minute per network
 * address, counted in each instance's memory before the caller is known. An
 * account was not bounded at all, and the tokens of a turn were logged and
 * never added up.
 *
 * What must hold:
 *  - a person's requests are counted by the token's subject, whatever
 *    address they come from, in the hour and in the day, and their turns'
 *    tokens in the day;
 *  - a request over a limit is a 429 problem with `Retry-After`, before any
 *    stream, and the model is not called;
 *  - one person's use takes nothing from another's;
 *  - a demo persona has lower limits, and one address cannot use them up;
 *  - with the store down a demo session is refused and anyone else goes
 *    through, with a warning;
 *  - the limits are settings an operator changes, and only an operator.
 */
const HOUR = 3_600_000;
const DAY = 86_400_000;
/** The start of a day, so an hour and a day begin together. */
const T0 = 20_000 * DAY;

const noRedis = { get: () => undefined } as any;

class DownStore {
  shared = true;
  get = jest.fn().mockRejectedValue(new Error('down'));
  set = jest.fn().mockRejectedValue(new Error('down'));
  readHash = jest.fn().mockRejectedValue(new Error('down'));
  incrementBy = jest.fn().mockRejectedValue(new Error('down'));
}

function setup(limits: Partial<AssistantBudgetLimits> = {}) {
  const store = new AccessStore(noRedis);
  const settings = new AssistantBudgetSettingsService(store);
  const inForce = { ...DEFAULT_ASSISTANT_BUDGET, ...limits };
  jest.spyOn(settings, 'limits').mockReturnValue(inForce);
  return { store, settings, budget: new AssistantBudgetService(store, settings) };
}

async function refusalOf(attempt: Promise<void>): Promise<AssistantBudgetRefusal> {
  try {
    await attempt;
  } catch (error) {
    if (error instanceof AssistantBudgetRefusal) return error;
    throw error;
  }
  throw new Error('not refused');
}

const alice = { userId: 'alice' };
const bob = { userId: 'bob' };
const demo = { userId: 'persona-1', demo: true };

describe('assistant chat budget', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  describe('the defaults', () => {
    it('are the documented numbers', () => {
      expect(DEFAULT_ASSISTANT_BUDGET).toEqual({
        requestsPerHour: 30,
        requestsPerDay: 200,
        tokensPerDay: 300_000,
        demoRequestsPerHour: 10,
        demoRequestsPerDay: 50,
        demoTokensPerDay: 50_000,
        demoAddressRequestsPerHour: 5,
      });
    });
  });

  describe('a person', () => {
    it('is refused past the hour’s requests, from any address, until the hour ends', async () => {
      const { budget } = setup({ requestsPerHour: 3 });
      await budget.admit(alice, '10.0.0.1', T0);
      await budget.admit(alice, '10.0.0.2', T0 + 1000);
      await budget.admit(alice, '10.0.0.3', T0 + 2000);

      const refusal = await refusalOf(budget.admit(alice, '10.0.0.4', T0 + 600_000));
      expect(refusal.getStatus()).toBe(429);
      expect(refusal.getResponse()).toMatchObject({
        code: 'assistant_budget_exceeded',
        limit: 'requests_per_hour',
        retry_after: 3000,
      });
      expect(refusal.retryAfterSeconds).toBe(3000);

      await expect(budget.admit(alice, '10.0.0.4', T0 + HOUR)).resolves.toBeUndefined();
    });

    it('does not use up another person’s hour', async () => {
      const { budget } = setup({ requestsPerHour: 1 });
      await budget.admit(alice, '10.0.0.1', T0);
      await refusalOf(budget.admit(alice, '10.0.0.1', T0));
      await expect(budget.admit(bob, '10.0.0.1', T0)).resolves.toBeUndefined();
    });

    it('is refused past the day’s requests, across hours, until the day ends', async () => {
      const { budget } = setup({ requestsPerHour: 2, requestsPerDay: 3 });
      await budget.admit(alice, undefined, T0);
      await budget.admit(alice, undefined, T0 + 1);
      await budget.admit(alice, undefined, T0 + HOUR);

      const refusal = await refusalOf(budget.admit(alice, undefined, T0 + HOUR + 1000));
      expect(refusal.getResponse()).toMatchObject({
        limit: 'requests_per_day',
        retry_after: 23 * 3600 - 1,
      });
      await expect(budget.admit(alice, undefined, T0 + DAY)).resolves.toBeUndefined();
    });

    it('requests refused by the hour do not use up the day', async () => {
      const { budget } = setup({ requestsPerHour: 1, requestsPerDay: 3 });
      await budget.admit(alice, undefined, T0);
      for (let i = 0; i < 20; i++) await refusalOf(budget.admit(alice, undefined, T0 + i));
      await expect(budget.admit(alice, undefined, T0 + HOUR)).resolves.toBeUndefined();
      await expect(budget.admit(alice, undefined, T0 + 2 * HOUR)).resolves.toBeUndefined();
      const refusal = await refusalOf(budget.admit(alice, undefined, T0 + 3 * HOUR));
      expect(refusal.getResponse()).toMatchObject({ limit: 'requests_per_day' });
    });

    it('is refused once the day’s tokens are used, and the turn that crosses the limit was the last', async () => {
      const { budget } = setup({ tokensPerDay: 1000 });
      await budget.admit(alice, undefined, T0);
      await budget.spend(alice, 600, T0);
      await budget.admit(alice, undefined, T0 + 1);
      await budget.spend(alice, 600, T0 + 1);

      const refusal = await refusalOf(budget.admit(alice, undefined, T0 + HOUR));
      expect(refusal.getStatus()).toBe(429);
      expect(refusal.getResponse()).toMatchObject({
        limit: 'tokens_per_day',
        retry_after: 23 * 3600,
      });
      await expect(budget.admit(bob, undefined, T0 + HOUR)).resolves.toBeUndefined();
      await expect(budget.admit(alice, undefined, T0 + DAY)).resolves.toBeUndefined();
    });

    it('a limit of 0 refuses every request', async () => {
      const { budget } = setup({ requestsPerHour: 0 });
      await refusalOf(budget.admit(alice, undefined, T0));
    });

    it('spending nothing, or nonsense, counts nothing', async () => {
      const { budget, store } = setup();
      const add = jest.spyOn(store, 'incrementBy');
      await budget.spend(alice, 0, T0);
      await budget.spend(alice, -5, T0);
      await budget.spend(alice, Number.NaN, T0);
      expect(add).not.toHaveBeenCalled();
    });
  });

  describe('a demo session', () => {
    it('shares the persona’s hour between addresses, lower than a person’s', async () => {
      const { budget } = setup({ demoRequestsPerHour: 2, requestsPerHour: 30 });
      await budget.admit(demo, '10.0.0.1', T0);
      await budget.admit(demo, '10.0.0.2', T0);
      const refusal = await refusalOf(budget.admit(demo, '10.0.0.3', T0));
      expect(refusal.getResponse()).toMatchObject({ limit: 'requests_per_hour' });
    });

    it('is known by the demo organisation as well as by the claim', async () => {
      const { budget } = setup({ demoRequestsPerHour: 1 });
      const persona = { userId: 'persona-2', orgId: DEMO_ORG_ID };
      await budget.admit(persona, '10.0.0.1', T0);
      await refusalOf(budget.admit(persona, '10.0.0.2', T0));
    });

    it('one address cannot use up the persona’s hour for the others', async () => {
      const { budget } = setup({ demoAddressRequestsPerHour: 2, demoRequestsPerHour: 4 });
      await budget.admit(demo, '10.0.0.1', T0);
      await budget.admit(demo, '10.0.0.1', T0);
      for (let i = 0; i < 20; i++) {
        const refusal = await refusalOf(budget.admit(demo, '10.0.0.1', T0));
        expect(refusal.getResponse()).toMatchObject({ limit: 'address_requests_per_hour' });
      }
      // The persona's hour has two left, whatever the first address went on asking.
      await expect(budget.admit(demo, '10.0.0.2', T0)).resolves.toBeUndefined();
      await expect(budget.admit(demo, '10.0.0.3', T0)).resolves.toBeUndefined();
      await refusalOf(budget.admit(demo, '10.0.0.4', T0));
    });

    it('an address’s allowance is across personas', async () => {
      const { budget } = setup({ demoAddressRequestsPerHour: 1 });
      await budget.admit({ userId: 'persona-1', demo: true }, '10.0.0.1', T0);
      await refusalOf(budget.admit({ userId: 'persona-2', demo: true }, '10.0.0.1', T0));
    });

    it('has tokens of its own', async () => {
      const { budget } = setup({ demoTokensPerDay: 100 });
      await budget.admit(demo, '10.0.0.1', T0);
      await budget.spend(demo, 100, T0);
      const refusal = await refusalOf(budget.admit(demo, '10.0.0.2', T0));
      expect(refusal.getResponse()).toMatchObject({ limit: 'tokens_per_day' });
    });

    it('never puts the address itself in a key', async () => {
      const { budget, store } = setup();
      const add = jest.spyOn(store, 'incrementBy');
      await budget.admit(demo, '203.0.113.77', T0);
      for (const [key] of add.mock.calls) expect(key).not.toContain('203.0.113.77');
    });
  });

  describe('when the store does not answer', () => {
    const down = () => {
      const store = new DownStore();
      const settings = new AssistantBudgetSettingsService(store as any);
      return { store, budget: new AssistantBudgetService(store as any, settings) };
    };

    it('a demo session is refused, 503 with a time to come back', async () => {
      const { budget } = down();
      const refusal = await refusalOf(budget.admit(demo, '10.0.0.1', T0));
      expect(refusal.getStatus()).toBe(503);
      expect(refusal.getResponse()).toMatchObject({ code: 'assistant_budget_unavailable' });
      expect(refusal.retryAfterSeconds).toBeGreaterThan(0);
    });

    it('anyone else goes through, and the log says so', async () => {
      const { budget } = down();
      await expect(budget.admit(alice, '10.0.0.1', T0)).resolves.toBeUndefined();
      expect(warn.mock.calls.map(([line]) => String(line)).join('\n')).toContain(
        'assistant budget store unavailable, request not counted',
      );
    });

    it('tokens that cannot be counted do not fail the turn', async () => {
      const { budget } = down();
      await expect(budget.spend(alice, 100, T0)).resolves.toBeUndefined();
    });
  });

  describe('the store’s counter', () => {
    it('answers the new value and forgets it when its time has passed', async () => {
      const store = new AccessStore(noRedis);
      const clock = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      expect(await store.incrementBy('k', 'n', 1, 60)).toBe(1);
      expect(await store.incrementBy('k', 'n', 4, 60)).toBe(5);
      expect(await store.readHash('k')).toEqual({ n: 5 });
      clock.mockReturnValue(1_000_000 + 61_000);
      expect(await store.readHash('k')).toEqual({});
      expect(await store.incrementBy('k', 'n', 1, 60)).toBe(1);
    });
  });

  describe('the settings', () => {
    it('anything malformed in the store is the default, limit by limit', () => {
      expect(parseAssistantBudgetSettings(null).limits).toEqual(DEFAULT_ASSISTANT_BUDGET);
      expect(parseAssistantBudgetSettings('{nonsense').limits).toEqual(DEFAULT_ASSISTANT_BUDGET);
      expect(
        parseAssistantBudgetSettings(
          JSON.stringify({ limits: { requestsPerHour: 7, requestsPerDay: -1, tokensPerDay: '9' } }),
        ).limits,
      ).toEqual({ ...DEFAULT_ASSISTANT_BUDGET, requestsPerHour: 7 });
    });

    it('a change is stored, is in force at once, and leaves the other limits', async () => {
      const store = new AccessStore(noRedis);
      const settings = new AssistantBudgetSettingsService(store);
      await settings.update({ requestsPerHour: 5 });
      expect(settings.limits()).toEqual({ ...DEFAULT_ASSISTANT_BUDGET, requestsPerHour: 5 });
      // Another instance reads the same.
      const other = new AssistantBudgetSettingsService(store);
      expect((await other.current()).limits.requestsPerHour).toBe(5);
    });

    it('refuses a limit that is not a whole number in range, and a change that names none', async () => {
      const settings = new AssistantBudgetSettingsService(new AccessStore(noRedis));
      for (const bad of [-1, 1.5, '10', null, 1e12]) {
        await expect(settings.update({ tokensPerDay: bad })).rejects.toBeInstanceOf(
          BadRequestException,
        );
      }
      await expect(settings.update({})).rejects.toBeInstanceOf(BadRequestException);
    });

    it('a store that is down leaves the defaults in force', async () => {
      const settings = new AssistantBudgetSettingsService(new DownStore() as any);
      expect(settings.limits()).toEqual(DEFAULT_ASSISTANT_BUDGET);
      expect((await settings.current()).limits).toEqual(DEFAULT_ASSISTANT_BUDGET);
    });
  });

  describe('the problem codes', () => {
    it('are in the catalogue with the statuses they come with', () => {
      expect(isProblemCode('assistant_budget_exceeded')).toBe(true);
      expect(PROBLEM_TYPES.assistant_budget_exceeded.status).toBe(429);
      expect(PROBLEM_TYPES.assistant_budget_unavailable.status).toBe(503);
    });
  });
});

/** Puts on the request the user the test names: the real guard's work is tested elsewhere. */
@Injectable()
class StubAuthGuard implements CanActivate {
  static user: Record<string, unknown> = {};
  canActivate(context: ExecutionContext): boolean {
    context.switchToHttp().getRequest().user = StubAuthGuard.user;
    return true;
  }
}

describe('POST /v1/assistant/chat with a budget', () => {
  let app: INestApplication;
  let store: AccessStore;
  let settings: AssistantBudgetSettingsService;
  const turns: string[] = [];
  let tokensPerTurn = 0;

  const assistant = {
    async *chat(
      userId: string,
      _message: string,
      _conversationId: string | undefined,
      _roles: string[],
      onUsage?: (usage: { inputTokens: number; outputTokens: number }) => Promise<void> | void,
    ) {
      turns.push(userId);
      yield 'data: {"type":"start"}\n\n';
      await onUsage?.({ inputTokens: tokensPerTurn, outputTokens: 0 });
      yield 'data: [DONE]\n\n';
    },
  };

  const person = (userId: string) => ({ userId, roles: ['user'] });
  const operator = { userId: 'op', roles: ['admin'], platformRole: 'superadmin' };

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const moduleRef = await Test.createTestingModule({
      controllers: [AssistantController, AssistantBudgetAdminController],
      providers: [
        { provide: APP_FILTER, useClass: ProblemDetailsFilter },
        { provide: AccessStore, useValue: new AccessStore(noRedis) },
        AssistantBudgetSettingsService,
        AssistantBudgetService,
        { provide: AssistantService, useValue: assistant },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(StubAuthGuard)
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ProblemValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    store = moduleRef.get(AccessStore);
    settings = moduleRef.get(AssistantBudgetSettingsService);
  });

  beforeEach(async () => {
    turns.length = 0;
    tokensPerTurn = 0;
    StubAuthGuard.user = person(`u-${Math.random()}`);
    await settings.update({ ...DEFAULT_ASSISTANT_BUDGET });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app.close();
  });

  const chat = (message = 'hello') =>
    request(app.getHttpServer()).post('/v1/assistant/chat').send({ message });
  const admin = () => request(app.getHttpServer());

  it('streams while the person is within their limits', async () => {
    const res = await chat().expect(201);
    expect(res.headers['content-type']).toMatch(/^text\/event-stream/);
    expect(res.text).toContain('[DONE]');
    expect(turns).toHaveLength(1);
  });

  it('past the hour’s limit: a 429 problem with Retry-After, and the model is not called', async () => {
    await settings.update({ requestsPerHour: 2 });
    await chat().expect(201);
    await chat().expect(201);

    const res = await chat().expect(429);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.body).toMatchObject({
      type: 'https://billing.inite.ai/docs/problems#assistant_budget_exceeded',
      title: 'Assistant limit reached',
      status: 429,
      code: 'assistant_budget_exceeded',
      limit: 'requests_per_hour',
    });
    const retryAfter = Number(res.headers['retry-after']);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(3600);
    expect(res.body.retry_after).toBe(retryAfter);
    expect(res.body.detail).toContain('Try again in');
    expect(turns).toHaveLength(2);
  });

  it('counts the subject, not the address: another person is not refused', async () => {
    await settings.update({ requestsPerHour: 1 });
    await chat().expect(201);
    await chat().expect(429);
    StubAuthGuard.user = person('someone-else');
    await chat().expect(201);
  });

  it('adds up the tokens of a person’s turns and refuses once the day’s are used', async () => {
    await settings.update({ tokensPerDay: 1000 });
    tokensPerTurn = 700;
    await chat().expect(201);
    await chat().expect(201);
    const res = await chat().expect(429);
    expect(res.body).toMatchObject({ code: 'assistant_budget_exceeded', limit: 'tokens_per_day' });
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(turns).toHaveLength(2);
  });

  it('a demo session: the address’s hour, then the persona’s', async () => {
    await settings.update({ demoAddressRequestsPerHour: 1 });
    StubAuthGuard.user = { userId: `demo-${Math.random()}`, roles: ['user'], demo: true };
    await chat().expect(201);
    const res = await chat().expect(429);
    expect(res.body).toMatchObject({ limit: 'address_requests_per_hour' });
  });

  it('store down: a demo session gets a 503 problem, a person their answer', async () => {
    const add = jest.spyOn(store, 'incrementBy').mockRejectedValue(new Error('down'));
    const read = jest.spyOn(store, 'readHash').mockRejectedValue(new Error('down'));
    try {
      await chat().expect(201);
      StubAuthGuard.user = { userId: 'demo-down', roles: ['user'], demo: true };
      const res = await chat().expect(503);
      expect(res.body).toMatchObject({ status: 503, code: 'assistant_budget_unavailable' });
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
      expect(turns).toHaveLength(1);
    } finally {
      add.mockRestore();
      read.mockRestore();
    }
  });

  it('a message over the service’s length is refused as invalid, before anything is counted', async () => {
    await settings.update({ requestsPerHour: 1 });
    const res = await chat('x'.repeat(ASSISTANT_MESSAGE_MAX_LENGTH + 1)).expect(400);
    expect(res.body).toMatchObject({ code: 'validation_failed' });
    expect(turns).toHaveLength(0);
    await chat('x'.repeat(ASSISTANT_MESSAGE_MAX_LENGTH)).expect(201);
  });

  describe('the operator’s settings', () => {
    it('are not for anyone else', async () => {
      await admin().get('/v1/admin/assistant/budget').expect(403);
      await admin().put('/v1/admin/assistant/budget').send({ requestsPerHour: 1 }).expect(403);
      expect(settings.limits().requestsPerHour).toBe(DEFAULT_ASSISTANT_BUDGET.requestsPerHour);
    });

    it('are read with their defaults and changed limit by limit', async () => {
      StubAuthGuard.user = operator;
      const before = await admin().get('/v1/admin/assistant/budget').expect(200);
      expect(before.body.defaults).toEqual(DEFAULT_ASSISTANT_BUDGET);
      expect(Object.keys(before.body.limits).sort()).toEqual([...ASSISTANT_BUDGET_FIELDS].sort());
      expect(before.body.shared).toBe(false);

      const after = await admin()
        .put('/v1/admin/assistant/budget')
        .send({ requestsPerHour: 1 })
        .expect(200);
      expect(after.body.limits).toEqual({ ...DEFAULT_ASSISTANT_BUDGET, requestsPerHour: 1 });
      expect(typeof after.body.updatedAt).toBe('string');

      // In force for the next request.
      StubAuthGuard.user = person('limited');
      await chat().expect(201);
      await chat().expect(429);
    });

    it('refuse a limit that is not a whole number in range, and a member they do not know', async () => {
      StubAuthGuard.user = operator;
      for (const body of [
        { requestsPerHour: -1 },
        { requestsPerHour: 1.5 },
        { requestsPerHour: '5' },
        { tokensPerDay: 1e12 },
        { requestsPerMinute: 5 },
        {},
      ]) {
        await admin().put('/v1/admin/assistant/budget').send(body).expect(400);
      }
      expect(settings.limits()).toEqual(DEFAULT_ASSISTANT_BUDGET);
    });
  });
});

describe('a chat turn reports the tokens it used', () => {
  const build = (stream: () => any) => {
    const conversations = {
      getOrCreate: jest.fn().mockResolvedValue({ id: 'c1' }),
      addMessage: jest.fn().mockResolvedValue({ id: 'm1' }),
      getMessages: jest.fn().mockResolvedValue([]),
    };
    const service = new AssistantService(
      { conversation: { findFirst: jest.fn() } } as any,
      conversations as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { toolsForRoles: () => [] } as any,
      {} as any,
      {
        model: 'test-model',
        messageParams: () => ({ model: 'test-model', max_tokens: 10 }),
      } as any,
      { messages: { stream } } as any,
    );
    return service;
  };

  const drain = async (turn: AsyncGenerator<string>) => {
    for await (const _chunk of turn) {
      // read to the end
    }
  };

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  it('when it ends well', async () => {
    const service = build(() => ({
      async *[Symbol.asyncIterator]() {},
      finalMessage: async () => ({
        stop_reason: 'end_turn',
        content: [],
        usage: { input_tokens: 120, output_tokens: 30 },
      }),
    }));
    const onUsage = jest.fn();
    await drain(service.chat('u1', 'hello', undefined, [], onUsage));
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledWith({ inputTokens: 120, outputTokens: 30 });
  });

  it('when it fails, and the failure is still the caller’s to handle', async () => {
    const service = build(() => {
      throw new Error('model down');
    });
    const onUsage = jest.fn();
    await expect(drain(service.chat('u1', 'hello', undefined, [], onUsage))).rejects.toThrow(
      'model down',
    );
    expect(onUsage).toHaveBeenCalledWith({ inputTokens: 0, outputTokens: 0 });
  });

  it('and a callback that throws does not fail the turn', async () => {
    const service = build(() => ({
      async *[Symbol.asyncIterator]() {},
      finalMessage: async () => ({ stop_reason: 'end_turn', content: [], usage: {} }),
    }));
    const onUsage = jest.fn().mockRejectedValue(new Error('store down'));
    await expect(
      drain(service.chat('u1', 'hello', undefined, [], onUsage)),
    ).resolves.toBeUndefined();
  });

  it('refuses a message over the length the DTO allows', async () => {
    const service = build(() => ({}));
    await expect(
      drain(service.chat('u1', 'x'.repeat(ASSISTANT_MESSAGE_MAX_LENGTH + 1))),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(ASSISTANT_MESSAGE_MAX_LENGTH).toBe(5000);
  });
});
