// SPDX-License-Identifier: AGPL-3.0-only

// Stopping a run's model call in this process: work that streams a run (a chat turn, a resume)
// registers an abort signal under the run id, and `ai.run.cancel` aborts it once the cancel
// committed. A cancel committed by another process (a server running several workers)
// reaches the run through its state instead: the run checks it after each step (`assertRunActive`).
import type { Id } from '@cophrase/ids';
import type { AiDeps } from '../contribution.ts';
import { AiRuntimeError } from '../runtime/errors.ts';
import { loadRun, type RunScope } from './lifecycle.ts';

const registries = new WeakMap<AiDeps, Map<Id<'run'>, Set<AbortController>>>();

function registry(deps: AiDeps): Map<Id<'run'>, Set<AbortController>> {
  let map = registries.get(deps);
  if (!map) {
    map = new Map();
    registries.set(deps, map);
  }
  return map;
}

export interface RunAbort {
  /** Aborted by `abortRun` (or by `parent`). */
  signal: AbortSignal;
  /** Unregisters; call when the work ended. */
  release: () => void;
}

/** Registers work on `runId` that `abortRun` can stop; `parent` aborts it too. */
export function registerRunAbort(deps: AiDeps, runId: Id<'run'>, parent?: AbortSignal): RunAbort {
  const controller = new AbortController();
  const map = registry(deps);
  let set = map.get(runId);
  if (!set) {
    set = new Set();
    map.set(runId, set);
  }
  set.add(controller);
  return {
    signal: parent ? AbortSignal.any([parent, controller.signal]) : controller.signal,
    release: () => {
      const current = map.get(runId);
      if (!current) return;
      current.delete(controller);
      if (current.size === 0) map.delete(runId);
    },
  };
}

/** Aborts every registered piece of work on `runId` in this process; true when there was any. */
export function abortRun(deps: AiDeps, runId: Id<'run'>): boolean {
  const set = registry(deps).get(runId);
  if (!set || set.size === 0) return false;
  for (const controller of set) controller.abort(new DOMException('Run cancelled', 'AbortError'));
  return true;
}

/** Throws `aborted` when the run is no longer active (cancelled elsewhere, or finished). */
export async function assertRunActive(
  deps: AiDeps,
  scope: RunScope,
  runId: Id<'run'>,
): Promise<void> {
  const run = await loadRun(deps.database(), scope, runId);
  if (!run || (run.state !== 'running' && run.state !== 'waiting_for_approval')) {
    throw new AiRuntimeError('aborted');
  }
}
