/**
 * One registration per BullMQ queue.
 *
 * `BullModule.registerQueue` builds a queue wherever it is called, and a
 * queue's `defaultJobOptions` belong to the instance that adds the job. The
 * `webhooks` queue was registered by the intake module with no options and by
 * the workers module with three attempts, so the same provider webhook had one
 * attempt when it was queued at intake and three when the recovery sweep
 * queued it. These tests need neither a database nor Redis; what a queued job
 * carries is read from Redis in `test/webhook-retry-exactly-once.spec.ts`.
 */
import { MODULE_METADATA } from '@nestjs/common/constants';
import { getQueueToken } from '@nestjs/bullmq';
import { AppModule } from '../src/app.module';
import { WEBHOOKS_QUEUE, WEBHOOK_JOB_OPTIONS, WebhookQueue } from '../src/webhooks/webhook-queue';
import { WebhookQueueModule } from '../src/webhooks/webhook-queue.module';
import { WebhooksService } from '../src/webhooks/webhooks.service';
import { WebhookRecoveryScheduler } from '../src/workers/webhook-recovery.scheduler';
import { TestAppModule } from './test-app.module';

type ModuleClass = new (...args: never[]) => unknown;
const QUEUE_TOKEN = /^BullQueue_/;

function unwrap(entry: any): any {
  return entry && typeof entry.forwardRef === 'function' ? entry.forwardRef() : entry;
}

/** Every `registerQueue` reachable from `root`: the queue's token and the module that asked. */
function queueRegistrations(root: ModuleClass): Array<{ token: string; by: string }> {
  const found: Array<{ token: string; by: string }> = [];
  const seen = new Set<ModuleClass>();
  const visit = (module: ModuleClass) => {
    if (seen.has(module)) return;
    seen.add(module);
    for (const raw of Reflect.getMetadata(MODULE_METADATA.IMPORTS, module) ?? []) {
      const entry = unwrap(raw);
      if (typeof entry === 'function') {
        visit(entry);
        continue;
      }
      // A dynamic module: each call is an instance of its own.
      for (const provider of entry?.providers ?? []) {
        if (typeof provider?.provide === 'string' && QUEUE_TOKEN.test(provider.provide)) {
          found.push({ token: provider.provide, by: module.name });
        }
      }
      if (typeof entry?.module === 'function') visit(entry.module);
    }
  };
  visit(root);
  return found;
}

describe.each([
  ['AppModule', AppModule],
  ['TestAppModule', TestAppModule],
])('queues of %s', (_name, root) => {
  const registrations = queueRegistrations(root as ModuleClass);

  it('finds the queues at all', () => {
    expect(registrations.map((r) => r.token)).toContain(getQueueToken(WEBHOOKS_QUEUE));
  });

  it('registers each queue once', () => {
    const byToken = new Map<string, string[]>();
    for (const { token, by } of registrations) {
      byToken.set(token, [...(byToken.get(token) ?? []), by]);
    }
    const twice = [...byToken].filter(([, modules]) => modules.length > 1);
    expect(twice).toEqual([]);
  });

  it('registers the webhooks queue in WebhookQueueModule', () => {
    expect(registrations.filter((r) => r.token === getQueueToken(WEBHOOKS_QUEUE))).toEqual([
      { token: getQueueToken(WEBHOOKS_QUEUE), by: WebhookQueueModule.name },
    ]);
  });
});

describe('the webhooks queue', () => {
  it('retries, and waits longer each time', () => {
    expect(WEBHOOK_JOB_OPTIONS.attempts).toBeGreaterThan(1);
    expect(WEBHOOK_JOB_OPTIONS.backoff).toMatchObject({ type: 'exponential' });
  });

  it('is not handed out raw: nobody outside can add a job with options of its own', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.EXPORTS, WebhookQueueModule)).toEqual([
      WebhookQueue,
    ]);
  });

  it('is reached through WebhookQueue by intake and by the recovery sweep', () => {
    for (const consumer of [WebhooksService, WebhookRecoveryScheduler]) {
      expect(Reflect.getMetadata('design:paramtypes', consumer)).toContain(WebhookQueue);
    }
  });
});
