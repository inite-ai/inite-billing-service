import { INestApplicationContext, Logger } from '@nestjs/common';
import { DRAIN_TIMEOUT_MS, ShutdownDrainService } from './shutdown-drain.service';

/** After the drain, how long the application may take to close before the process exits anyway. */
export const CLOSE_TIMEOUT_MS = 8_000;

export interface GracefulShutdownOptions {
  signals?: NodeJS.Signals[];
  drainTimeoutMs?: number;
  closeTimeoutMs?: number;
  /** Replaced in tests; the process really exits otherwise. */
  exit?: (code: number) => void;
}

/**
 * Stop the process in order when it is told to (SIGTERM from `docker stop`,
 * SIGINT from a terminal):
 *
 *  1. background work stops taking more and finishes what it has
 *     ({@link ShutdownDrainService});
 *  2. the application closes — the HTTP server, then every `onModuleDestroy`,
 *     `beforeApplicationShutdown` and `onApplicationShutdown` hook;
 *  3. the process exits 0, or 1 if closing did not end in time.
 *
 * `app.enableShutdownHooks()` is not used: it runs the hooks straight away on
 * a signal, database disconnects first, with no step before them in which the
 * work in flight could finish. `app.close()` runs the same hooks.
 *
 * The whole of it fits in the 30 s the deploy gives a container: 20 s to
 * drain, 8 s to close, and a watchdog one second after that. A second signal while it runs is ignored; `docker
 * stop` follows up with SIGKILL on its own.
 */
export function installGracefulShutdown(
  app: INestApplicationContext,
  options: GracefulShutdownOptions = {},
): { shutdown: (signal: string) => Promise<void> } {
  const logger = new Logger('GracefulShutdown');
  const signals = options.signals ?? ['SIGTERM', 'SIGINT'];
  const drainTimeoutMs = options.drainTimeoutMs ?? DRAIN_TIMEOUT_MS;
  const closeTimeoutMs = options.closeTimeoutMs ?? CLOSE_TIMEOUT_MS;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const drain = app.get(ShutdownDrainService);
  drain.watch();

  let stopping: Promise<void> | null = null;
  const shutdown = (signal: string): Promise<void> => {
    stopping ??= (async () => {
      logger.log(`${signal} received: finishing work in flight, then closing`);
      // Whatever the steps below do, the process is gone by then.
      const watchdog = setTimeout(
        () => {
          logger.error('The stop did not end in time: exiting');
          exit(1);
        },
        drainTimeoutMs + closeTimeoutMs + 1_000,
      );
      watchdog.unref();
      try {
        await drain.drain(drainTimeoutMs);
      } catch (error: any) {
        logger.error(`Drain failed: ${error?.message}`);
      }

      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<'late'>((resolve) => {
        timer = setTimeout(() => resolve('late'), closeTimeoutMs);
        timer.unref();
      });
      const closed = app.close().then(
        () => 'closed' as const,
        (error: any) => {
          logger.error(`Close failed: ${error?.message}`);
          return 'failed' as const;
        },
      );
      const outcome = await Promise.race([closed, late]);
      if (timer) clearTimeout(timer);
      clearTimeout(watchdog);
      if (outcome === 'closed') {
        logger.log('Closed');
        exit(0);
      } else {
        if (outcome === 'late') {
          logger.error(`Not closed after ${closeTimeoutMs} ms (an open connection?): exiting`);
        }
        exit(1);
      }
    })();
    return stopping;
  };

  for (const signal of signals) {
    process.on(signal, () => void shutdown(signal));
  }
  return { shutdown };
}
