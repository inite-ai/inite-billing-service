import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { JobsOptions, Queue } from 'bullmq';
import { requestContext } from '../common/request-context';

export const WEBHOOKS_QUEUE = 'webhooks';
export const WEBHOOK_JOB = 'process-webhook';

/**
 * The one retry policy of a stored provider webhook, whoever queued it.
 *
 * The queue used to be registered twice: by the intake module with no options
 * and by the workers module with three attempts. A queue's options belong to
 * the instance that adds the job, so a webhook queued at intake had a single
 * attempt and the same webhook queued by the recovery sweep had three.
 *
 * Five attempts, 2 s doubling: 2, 4, 8 and 16 s apart, half a minute in all.
 * That covers what fails for a moment (the provider's status endpoint, a
 * connection that was not free). What fails for longer is taken up again by
 * the recovery sweep, see `WebhookRecoveryScheduler`.
 */
export const WEBHOOK_JOB_OPTIONS: JobsOptions = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 2000 },
  removeOnComplete: true,
  removeOnFail: 1000,
};

export interface WebhookJobData {
  rail: string;
  webhookId: string;
  /**
   * The id of the request that queued the job (the provider's delivery), so
   * the worker's log lines can be found by it. Absent when the recovery sweep
   * queued it.
   */
  requestId?: string;
}

/**
 * One job per stored event: a second request for the same event joins it.
 *
 * BullMQ refuses a custom job id that contains a colon ("Custom Id cannot
 * contain :"); only an id of exactly three colon-separated parts gets through,
 * for old repeatable jobs. `webhook:<rail>:<webhookId>` was such an id by
 * luck, for as long as the provider's event id had no colon of its own. One
 * that has (`evt:123`, a URN, a chain-qualified transaction id) made every
 * `add` throw after the event was stored, at intake and at every sweep.
 *
 * So the colon is written `%3A`, and `%` itself `%25` so that the encoding can
 * be read back one way only: two different (rail, webhookId) pairs never share
 * an id, and the same pair always has the same one. A rail code has no colon,
 * so the first encoded colon after `webhook` always ends the rail. Nothing
 * else is touched: unlike `encodeURIComponent` this cannot throw on a lone
 * surrogate in a provider's id.
 */
export const webhookJobId = (rail: string, webhookId: string) =>
  `webhook:${rail}:${webhookId}`.replace(/[%:]/g, (c) => (c === '%' ? '%25' : '%3A'));

/**
 * The only way a stored webhook reaches the queue: intake, the provider's
 * re-delivery and the recovery sweep all call `enqueue`, so the job id and the
 * retry policy are the same for all three.
 */
@Injectable()
export class WebhookQueue {
  private readonly logger = new Logger(WebhookQueue.name);

  constructor(@InjectQueue(WEBHOOKS_QUEUE) private readonly queue: Queue<WebhookJobData>) {}

  async enqueue(rail: string, webhookId: string): Promise<void> {
    const jobId = webhookJobId(rail, webhookId);
    await this.forgetGivenUp(jobId);
    const requestId = requestContext.getRequestId();
    await this.queue.add(
      WEBHOOK_JOB,
      requestId ? { rail, webhookId, requestId } : { rail, webhookId },
      { jobId },
    );
  }

  /**
   * A job that used up its attempts is kept (`removeOnFail`) and keeps its id,
   * and BullMQ answers an `add` under an id it knows by doing nothing. So a
   * provider's re-delivery of an event whose job had failed, and the recovery
   * sweep's, were both dropped without a word until a thousand later failures
   * pushed the old job out. It is removed first, so the id is free again.
   *
   * Only a job that has given up is removed: one that is waiting, delayed or
   * running is the job this request should join.
   */
  private async forgetGivenUp(jobId: string): Promise<void> {
    try {
      const kept = await this.queue.getJob(jobId);
      if (kept && (await kept.isFailed())) await kept.remove();
    } catch (error: any) {
      // Somebody else re-queued it between the two calls and a worker holds
      // it now: that is the outcome wanted here.
      this.logger.debug(`Could not remove the finished job ${jobId}: ${error?.message}`);
    }
  }
}
