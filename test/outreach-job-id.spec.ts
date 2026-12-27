import { Queue } from 'bullmq';
import { OutreachService, outreachJobId } from '../src/outreach/outreach.service';
import { bullConnectionFromUrl } from '../src/common/redis-connection';
import { DEFAULT_TEST_REDIS_URL, workerBullPrefix } from './helpers/isolation';

/**
 * The id an outreach job is queued under, against the installed BullMQ and a
 * real Redis. The trigger keys are the four shapes
 * `outreach-triggers.scheduler.ts` builds.
 */
describe('outreach job id', () => {
  const SUB = '7b0c2f0e-5d0a-4f43-9d58-0e4f3b1a9c11';
  const PERIOD_END = new Date('2026-12-31T10:00:00.000Z').toISOString();
  const KEYS = [
    `abandoned_checkout:${SUB}`,
    `dunning:${SUB}:${PERIOD_END}:d1`,
    `winback:${SUB}:${PERIOD_END}`,
    `trial_ending:${SUB}:${PERIOD_END}`,
  ];

  let queue: Queue;

  beforeAll(() => {
    queue = new Queue('outreach', {
      connection: bullConnectionFromUrl(process.env.REDIS_URL || DEFAULT_TEST_REDIS_URL),
      prefix: `${workerBullPrefix()}-outreach-job-id-${process.pid}`,
    });
  });

  afterAll(async () => {
    await queue.obliterate({ force: true });
    await queue.close();
  });

  it.each(KEYS)('BullMQ refuses the trigger key %s as a job id', async (key) => {
    await expect(queue.add('process', { outreachId: 'x' }, { jobId: key })).rejects.toThrow(
      'Custom Id cannot contain :',
    );
  });

  it.each(KEYS)('and takes the encoded id of %s, once', async (key) => {
    const jobId = outreachJobId(key);
    expect(jobId).not.toContain(':');

    const first = await queue.add('process', { outreachId: 'first' }, { jobId });
    const second = await queue.add('process', { outreachId: 'second' }, { jobId });
    expect(first.id).toBe(jobId);
    expect(second.id).toBe(jobId);

    // The second add collapsed onto the first: one job, with the first's data.
    const stored = await queue.getJob(jobId);
    expect(stored?.data).toEqual({ outreachId: 'first' });
    const ids = (await queue.getJobs(['waiting', 'delayed', 'active'])).map((job) => job.id);
    expect(ids.filter((id) => id === jobId)).toHaveLength(1);
  });

  it('gives different keys different ids', () => {
    const tricky = ['a:b', 'a%3Ab', 'a_b', 'a:b:c', 'a:b%3Ac', ...KEYS];
    expect(new Set(tricky.map(outreachJobId)).size).toBe(tricky.length);
    for (const key of tricky) expect(decodeURIComponent(outreachJobId(key))).toBe(key);
  });

  it('OutreachService.enqueue writes the row and queues its job; a repeat does neither', async () => {
    const rows = new Map<string, string>();
    const prisma: any = {
      outreachMessage: {
        create: jest.fn(async ({ data }: any) => {
          if (rows.has(data.triggerKey))
            throw Object.assign(new Error('unique'), { code: 'P2002' });
          const id = `row-${rows.size + 1}`;
          rows.set(data.triggerKey, id);
          return { id };
        }),
      },
    };
    const service = new OutreachService(
      prisma,
      { get: () => undefined } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      queue,
    );
    const key = `dunning:${SUB}:${PERIOD_END}:d3`;
    const input = { trigger: 'dunning', triggerKey: key, userId: 'user-1', step: 3 };

    await expect(service.enqueue(input)).resolves.toBe(true);
    await expect(service.enqueue(input)).resolves.toBe(false);

    const job = await queue.getJob(outreachJobId(key));
    expect(job?.data).toEqual({ outreachId: 'row-1' });
    expect(prisma.outreachMessage.create).toHaveBeenCalledTimes(2);
  });
});
