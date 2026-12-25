import { Injectable, Logger } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { SchedulerRegistry } from '@nestjs/schedule';
import { WorkerHost } from '@nestjs/bullmq';
import type { Worker } from 'bullmq';

/**
 * How long a stop waits for work in flight. The deploy stops a container with
 * `docker stop -t 30` (deploy/gapless-swap.sh, and `stop_grace_period` in
 * deploy/docker-compose.prod.yml); 20 s of that is for jobs and scheduled runs
 * to finish, the rest for closing the application.
 */
export const DRAIN_TIMEOUT_MS = 20_000;

export interface DrainReport {
  /** Everything in flight finished before the deadline. */
  clean: boolean;
  /** Queues whose worker still had a job running at the deadline. */
  unfinishedQueues: string[];
  /** Scheduled runs still going at the deadline. */
  unfinishedRuns: string[];
  waitedMs: number;
}

interface TrackedCron {
  stop(): unknown;
  _callbacks?: unknown;
}

/**
 * Stops the background work of this process before the application closes.
 *
 * Nest's own shutdown runs `onModuleDestroy` first — where the database
 * clients disconnect — and closes the BullMQ workers last, so a job in flight
 * would lose its database half way. This is called before any of that
 * (src/common/shutdown/graceful-shutdown.ts), and:
 *
 *  1. stops every cron job, so no scheduled run starts;
 *  2. pauses every BullMQ worker, so it takes no new job, and waits for the
 *     jobs it is running;
 *  3. waits for the scheduled runs already going.
 *
 * At the deadline it stops waiting. A worker that is still busy is closed by
 * force: its job keeps its lock until the lock expires (30 s by default) and
 * BullMQ's stalled check on another worker then puts it back in the queue —
 * it is not handed back while its function may still be running here, which
 * would have two processes work on one job. A scheduled run that is still
 * going is cut when the process exits, and its cron lock expires by its TTL.
 */
@Injectable()
export class ShutdownDrainService {
  private readonly logger = new Logger(ShutdownDrainService.name);
  private readonly running = new Map<Promise<unknown>, string>();
  private watching = false;
  private draining: Promise<DrainReport> | null = null;

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly scheduler: SchedulerRegistry,
  ) {}

  /** True from the moment a stop began. */
  get stopping(): boolean {
    return this.draining !== null;
  }

  /**
   * Start keeping track of scheduled runs, so a stop can wait for the ones in
   * flight. Called once the application is up: the cron jobs exist by then.
   *
   * The `cron` package does not say whether an async callback is still
   * running unless the job was created with `waitForCompletion`, which would
   * also change when ticks are skipped. So each job's callbacks are wrapped
   * to note the promise they return. That list is not part of the package's
   * documented surface; if it is ever not there, this says so at start and a
   * stop goes on without waiting for scheduled runs.
   */
  watch(): void {
    if (this.watching) return;
    this.watching = true;
    let tracked = 0;
    let untracked = 0;
    for (const [name, job] of this.cronJobs()) {
      const callbacks = job._callbacks;
      if (!Array.isArray(callbacks)) {
        untracked++;
        continue;
      }
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      const drain = this;
      job._callbacks = callbacks.map(
        (callback: (...args: unknown[]) => unknown) =>
          function tracked(this: unknown, ...args: unknown[]) {
            const result = callback.apply(this, args);
            drain.track(name, result);
            return result;
          },
      );
      tracked++;
    }
    if (untracked > 0) {
      this.logger.warn(
        `${untracked} cron job(s) cannot be tracked: a stop will not wait for their runs in flight`,
      );
    }
    this.logger.log(`Graceful stop: watching ${tracked} cron job(s)`);
  }

  /** Note a run in flight; forgotten when it settles. */
  track(name: string, run: unknown): void {
    if (!run || typeof (run as Promise<unknown>).then !== 'function') return;
    const settled = Promise.resolve(run).then(
      () => undefined,
      () => undefined,
    );
    this.running.set(settled, name);
    void settled.then(() => this.running.delete(settled));
  }

  /**
   * Stop taking work and wait for what is in flight, at most `timeoutMs`.
   * A second call returns the first one's result.
   */
  drain(timeoutMs = DRAIN_TIMEOUT_MS): Promise<DrainReport> {
    this.draining ??= this.doDrain(timeoutMs);
    return this.draining;
  }

  private async doDrain(timeoutMs: number): Promise<DrainReport> {
    const startedAt = Date.now();

    // 1. No new scheduled run.
    for (const [name, job] of this.cronJobs()) {
      try {
        void job.stop();
      } catch (error: any) {
        this.logger.warn(`Could not stop cron job ${name}: ${error?.message}`);
      }
    }

    // 2. No new job; wait for the ones running.
    const workers = this.workers();
    const idle = new Set<Worker>();
    const pauses = workers.map(async (worker) => {
      try {
        // A worker still connecting (a stop right after start) is paused once
        // it is connected: pausing it mid-connect breaks the connection.
        await worker.waitUntilReady();
        await worker.pause();
      } catch (error: any) {
        this.logger.warn(`Worker of ${worker.name} did not pause cleanly: ${error?.message}`);
      }
      idle.add(worker);
    });

    // 3. Wait for scheduled runs in flight — and for any that slipped in
    // between the tick and the stop above.
    const runs = (async () => {
      while (this.running.size > 0) await Promise.all([...this.running.keys()]);
    })();

    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'deadline'>((resolve) => {
      timer = setTimeout(() => resolve('deadline'), timeoutMs);
    });
    const outcome = await Promise.race([
      Promise.all([...pauses, runs]).then(() => 'done' as const),
      deadline,
    ]);
    if (timer) clearTimeout(timer);

    const unfinishedQueues = workers.filter((w) => !idle.has(w)).map((w) => w.name);
    const unfinishedRuns = [...new Set(this.running.values())];

    // A worker still busy is closed without waiting, so the application's own
    // close (which closes every worker, waiting for its jobs) cannot hang on it.
    await Promise.all(
      workers
        .filter((w) => !idle.has(w))
        .map((w) =>
          w
            .close(true)
            .catch((error: any) =>
              this.logger.warn(`Worker of ${w.name} did not close: ${error?.message}`),
            ),
        ),
    );

    const report: DrainReport = {
      clean: outcome === 'done',
      unfinishedQueues,
      unfinishedRuns,
      waitedMs: Date.now() - startedAt,
    };
    if (report.clean) {
      this.logger.log(
        `Graceful stop: ${workers.length} worker(s) and the scheduled runs finished in ${report.waitedMs} ms`,
      );
    } else {
      this.logger.warn(
        `Graceful stop: still running after ${report.waitedMs} ms — ` +
          `queues [${unfinishedQueues.join(', ')}], scheduled runs [${unfinishedRuns.join(', ')}]. ` +
          `Their jobs return to the queue when their locks expire; the runs are cut.`,
      );
    }
    return report;
  }

  private cronJobs(): Array<[string, TrackedCron]> {
    try {
      return [...this.scheduler.getCronJobs().entries()] as unknown as Array<[string, TrackedCron]>;
    } catch {
      return [];
    }
  }

  /** The BullMQ worker behind every `@Processor` of the application. */
  private workers(): Worker[] {
    const workers: Worker[] = [];
    for (const wrapper of this.discovery.getProviders()) {
      const instance = wrapper.instance as unknown;
      if (!(instance instanceof WorkerHost)) continue;
      try {
        // Throws when the processor has no worker (a manual registration).
        const worker = instance.worker as Worker | undefined;
        if (worker) workers.push(worker);
      } catch {
        /* no worker to stop */
      }
    }
    return workers;
  }
}
