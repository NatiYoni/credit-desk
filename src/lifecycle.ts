import type { Logger } from './log.ts';

/**
 * Runs `stop` once on SIGTERM or SIGINT, then exits. Kubernetes sends SIGTERM and waits
 * terminationGracePeriodSeconds before it kills the process, so `limitMs` has to be shorter.
 */
export function onShutdown(log: Logger, limitMs: number, stop: () => Promise<void>): void {
  let stopping = false;
  const handle = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, 'stopping');
    setTimeout(() => {
      log.error('did not stop in time');
      process.exit(1);
    }, limitMs).unref();
    stop().then(
      () => {
        log.info('stopped');
        process.exit(0);
      },
      (error) => {
        log.error({ err: error }, 'failed while stopping');
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', handle);
  process.on('SIGINT', handle);
}

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done);
  });

/** Resolves when `check` first succeeds. The pod stays unready until then. */
export async function waitUntil(check: () => Promise<boolean>, log: Logger, what: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      if (await check()) return;
      log.warn({ attempt }, `waiting: ${what}`);
    } catch (error) {
      log.warn({ attempt, err: error }, `waiting: ${what}`);
    }
    await sleep(Math.min(250 * 2 ** attempt, 5_000));
  }
}
