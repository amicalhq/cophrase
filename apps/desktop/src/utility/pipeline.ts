// SPDX-License-Identifier: AGPL-3.0-only

// The built-in server's background work and its pause.
// Normally one job runner runs every job kind (sync, the AI pipeline, sends, maintenance).
// Paused, that runner stops and a second one runs only the kinds that run while paused: the send
// job, so the sends the user chose to send now still go out, and the kinds the options name
// (`UtilityOptions.runWhilePaused`). Resuming swaps them back. Nothing else changes data in the
// background meanwhile, and pages only read.
import type { InProcessDispatcher, JobDefinition, JobRunner } from '@cophrase/server';

/** How a page's change is refused while background work is paused. */
export interface PausedRefusal {
  message: string;
  /** `details.reason` of the refusal. */
  reason: string;
}

/** The refusal, unless `UtilityOptions.pausedRefusal` words its own. */
export const PAUSED_REFUSAL: PausedRefusal = {
  message: 'Background work is paused. Changes can be made again once it resumes.',
  reason: 'paused',
};

/** The answer to a page's change while background work is paused. */
export function pausedResponse(refusal: PausedRefusal = PAUSED_REFUSAL) {
  return {
    status: 409,
    headers: { 'content-type': 'application/json' },
    body: { code: 'conflict', message: refusal.message, details: { reason: refusal.reason } },
  };
}

/**
 * A page's view of the dispatcher while background work is paused: reads go through, changes
 * are refused. Main's own connection keeps the full dispatcher.
 */
export function readOnlyWhile(
  dispatcher: InProcessDispatcher,
  paused: () => boolean,
  refusal?: PausedRefusal,
): InProcessDispatcher {
  return {
    ...dispatcher,
    request: (request) =>
      paused() && request.method !== 'GET'
        ? Promise.resolve(pausedResponse(refusal))
        : dispatcher.request(request),
  };
}

/** The send job's kind (`@cophrase/mail`): queued sends the user chose to send now. */
export const SEND_JOB_KIND = 'mail.send';

export interface Pipeline {
  readonly paused: boolean;
  /** Starts the runner the state calls for (at boot). */
  start(): Promise<void>;
  /** Stops the full runner and starts the paused one. Idempotent. */
  pause(): Promise<void>;
  /** Stops the paused runner and starts the full one again. Idempotent. */
  resume(): Promise<void>;
  /** Stops whichever runner runs (shutdown). */
  stop(): Promise<void>;
}

export function createPipeline(options: {
  jobs: Record<string, JobDefinition>;
  createRunner: (jobs: Record<string, JobDefinition>) => JobRunner;
  /** Start with the paused runner (the main process launched the server paused). */
  paused?: boolean;
  /** Job kinds that run while paused, beside the send job. */
  runWhilePaused?: readonly string[];
}): Pipeline {
  const whilePaused = new Set([SEND_JOB_KIND, ...(options.runWhilePaused ?? [])]);
  const pausedJobs = Object.fromEntries(
    Object.entries(options.jobs).filter(([kind]) => whilePaused.has(kind)),
  );
  const full = options.createRunner(options.jobs);
  const reduced = options.createRunner(pausedJobs);
  let paused = options.paused === true;
  let started = false;
  // One change at a time: a pause during a resume waits for it.
  let queue: Promise<void> = Promise.resolve();
  const serial = (fn: () => Promise<void>) => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };
  const current = () => (paused ? reduced : full);
  return {
    get paused() {
      return paused;
    },
    start: () =>
      serial(async () => {
        if (started) return;
        started = true;
        await current().start();
      }),
    pause: () =>
      serial(async () => {
        if (paused) return;
        paused = true;
        if (!started) return;
        await full.stop();
        await reduced.start();
      }),
    resume: () =>
      serial(async () => {
        if (!paused) return;
        paused = false;
        if (!started) return;
        await reduced.stop();
        await full.start();
      }),
    stop: () =>
      serial(async () => {
        started = false;
        await Promise.all([full.stop(), reduced.stop()]);
      }),
  };
}
