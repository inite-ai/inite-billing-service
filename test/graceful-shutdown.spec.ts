import {
  Injectable,
  INestApplication,
  OnApplicationShutdown,
  OnModuleDestroy,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BullModule, Processor, WorkerHost, getQueueToken } from '@nestjs/bullmq';
import { Cron, ScheduleModule } from '@nestjs/schedule';
import { Job, Queue, Worker } from 'bullmq';
import { ShutdownModule } from '../src/common/shutdown/shutdown.module';
import { installGracefulShutdown } from '../src/common/shutdown/graceful-shutdown';
import { bullConnectionFromUrl } from '../src/common/redis-connection';
import { DEFAULT_TEST_REDIS_URL, workerBullPrefix } from './helpers/isolation';

/**
 * A stop of the process, with a real Redis, real BullMQ workers and a real
 * cron job: what SIGTERM does once it reaches the application. (That it does
 * reach it in the container is test/graceful-stop/run.sh.)
 */
const QUEUE = 'drain-test';
const connection = () => bullConnectionFromUrl(process.env.REDIS_URL || DEFAULT_TEST_REDIS_URL);

/** What happened, in order. */
let events: string[] = [];
/** Jobs and ticks wait on these until a test lets them go. */
let gates: Record<string, { promise: Promise<void>; open: () => void }> = {};
const gate = (name: string) => {
  if (!gates[name]) {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    gates[name] = { promise, open };
  }
  return gates[name];
};
let holdTicks = false;

@Processor(QUEUE, { concurrency: 2, lockDuration: 1000, stalledInterval: 500 })
class SlowProcessor extends WorkerHost {
  async process(job: Job<{ name: string }>): Promise<void> {
    events.push(`job:${job.data.name}:started`);
    await gate(job.data.name).promise;
    events.push(`job:${job.data.name}:finished`);
  }
}

@Injectable()
class Ticker {
  @Cron('* * * * * *', { name: 'drain-test-tick' })
  async tick(): Promise<void> {
    events.push('tick:started');
    if (holdTicks) await gate('tick').promise;
    events.push('tick:finished');
  }
}

@Injectable()
class Resource implements OnModuleDestroy, OnApplicationShutdown {
  onModuleDestroy(): void {
    events.push('onModuleDestroy');
  }
  onApplicationShutdown(): void {
    events.push('onApplicationShutdown');
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: () => boolean, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!what()) {
    if (Date.now() > deadline) throw new Error(`timed out; events: ${events.join(', ')}`);
    await sleep(20);
  }
};
const count = (event: string) => events.filter((e) => e === event).length;

describe('graceful shutdown', () => {
  let app: INestApplication;
  let queue: Queue;
  let prefix: string;
  let exits: number[];
  let run = 0;
  /** Opened after the application is gone, to see what it left in Redis. */
  let outside: Queue;

  const start = async (options: { drainTimeoutMs?: number; signals?: NodeJS.Signals[] } = {}) => {
    events = [];
    gates = {};
    exits = [];
    holdTicks = false;
    prefix = `${workerBullPrefix()}-drain-${process.pid}-${++run}`;
    const moduleRef = await Test.createTestingModule({
      imports: [
        ScheduleModule.forRoot(),
        BullModule.forRoot({ connection: connection(), prefix }),
        BullModule.registerQueue({ name: QUEUE }),
        ShutdownModule,
      ],
      providers: [SlowProcessor, Ticker, Resource],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    queue = app.get<Queue>(getQueueToken(QUEUE));
    outside = new Queue(QUEUE, { connection: connection(), prefix });
    return installGracefulShutdown(app, {
      signals: options.signals ?? [],
      drainTimeoutMs: options.drainTimeoutMs ?? 10_000,
      closeTimeoutMs: 5_000,
      exit: (code) => exits.push(code),
    });
  };

  afterEach(async () => {
    // Let anything a test left waiting go, so nothing outlives it.
    holdTicks = false;
    for (const name of Object.keys(gates)) gates[name].open();
    await app.close().catch(() => undefined);
    await outside.obliterate({ force: true }).catch(() => undefined);
    await outside.close();
  });

  it('lets a job in flight finish, takes no new one, then runs the shutdown hooks and exits 0', async () => {
    const { shutdown } = await start();
    await queue.add('work', { name: 'a' });
    await until(() => events.includes('job:a:started'));

    const stopped = shutdown('SIGTERM');
    await sleep(300);
    // Queued after the stop began: it is nobody's here any more.
    await outside.add('work', { name: 'b' });
    await sleep(700);

    expect(exits).toEqual([]);
    expect(events).not.toContain('job:a:finished');
    expect(events).not.toContain('onModuleDestroy');

    gate('a').open();
    await stopped;

    expect(exits).toEqual([0]);
    expect(events).not.toContain('job:b:started');
    // The job finished while the application was whole: before any hook ran.
    const order = events.filter((e) => !e.startsWith('tick'));
    expect(order).toEqual([
      'job:a:started',
      'job:a:finished',
      'onModuleDestroy',
      'onApplicationShutdown',
    ]);
    expect(await outside.getJobCounts('waiting', 'active', 'completed')).toMatchObject({
      waiting: 1,
      active: 0,
      completed: 1,
    });
  });

  it('waits for a scheduled run in flight and starts no other', async () => {
    const { shutdown } = await start();
    holdTicks = true;
    await until(() => count('tick:started') >= 1, 3000);

    const stopped = shutdown('SIGTERM');
    await sleep(100);
    const startedByThen = count('tick:started');
    // Two more seconds of a job that fires every second.
    await sleep(2100);

    expect(count('tick:started')).toBe(startedByThen);
    expect(exits).toEqual([]);
    expect(events).not.toContain('onModuleDestroy');

    holdTicks = false;
    gate('tick').open();
    await stopped;

    expect(exits).toEqual([0]);
    expect(count('tick:finished')).toBe(startedByThen);
    expect(events.indexOf('onModuleDestroy')).toBeGreaterThan(events.lastIndexOf('tick:finished'));
  });

  it('stops waiting at the deadline, and the job it left goes back to the queue for another worker', async () => {
    const { shutdown } = await start({ drainTimeoutMs: 400 });
    await queue.add('work', { name: 'stuck' });
    await until(() => events.includes('job:stuck:started'));

    const began = Date.now();
    await shutdown('SIGTERM');
    const took = Date.now() - began;

    expect(exits).toEqual([0]);
    expect(took).toBeGreaterThanOrEqual(400);
    expect(took).toBeLessThan(3000);
    expect(events).not.toContain('job:stuck:finished');
    expect(events).toContain('onApplicationShutdown');
    // Still held by the worker that is gone; nothing handed it back early.
    expect(await outside.getJobCounts('active')).toMatchObject({ active: 1 });

    // Another process's worker: its stalled check finds the job once the lock
    // (1 s here, 30 s by default) has expired, and runs it.
    const reran: string[] = [];
    const other = new Worker(
      QUEUE,
      async (job) => {
        reran.push(job.data.name);
      },
      { connection: connection(), prefix, lockDuration: 1000, stalledInterval: 500 },
    );
    try {
      await until(() => reran.includes('stuck'), 10_000);
    } finally {
      await other.close();
    }
    expect(reran).toEqual(['stuck']);
  });

  it('a stop asked for twice runs once', async () => {
    const { shutdown } = await start();
    await Promise.all([shutdown('SIGTERM'), shutdown('SIGINT'), shutdown('SIGTERM')]);
    expect(exits).toEqual([0]);
    expect(count('onModuleDestroy')).toBe(1);
  });

  it('is what the signal starts', async () => {
    const before = process.listeners('SIGUSR2');
    await start({ signals: ['SIGUSR2'] });
    const added = process.listeners('SIGUSR2').filter((l) => !before.includes(l));
    try {
      expect(added).toHaveLength(1);
      // The listener, called as the signal would call it.
      (added[0] as (signal: string) => void)('SIGUSR2');
      await until(() => exits.length > 0);
      expect(exits).toEqual([0]);
      expect(events).toContain('onApplicationShutdown');
    } finally {
      for (const listener of added) process.removeListener('SIGUSR2', listener);
    }
  });
});
