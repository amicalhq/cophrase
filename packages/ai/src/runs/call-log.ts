// SPDX-License-Identifier: AGPL-3.0-only

// The model calls of runs this process is timing, for one log line per run (`ai run`): how long
// the run took, its model calls each with its model and duration, and when its first chunk went
// out. Only runs that called `startRunLog` are recorded (chat turns), so a run started elsewhere
// keeps nothing here. Process-local: a run's calls are made by the process that runs it.
import type { Id } from '@cophrase/ids';

export interface RunModelCall {
  model: string;
  ms: number;
  outcome: 'ok' | 'error';
  inputTokens: number;
  outputTokens: number;
}

interface RunLog {
  startedAt: number;
  firstChunkAt: number | null;
  calls: RunModelCall[];
}

/** Most runs timed at once (a run that never finished is dropped first). */
export const MAX_TIMED_RUNS = 1000;

const runs = new Map<Id<'run'>, RunLog>();

/** Starts timing a run. */
export function startRunLog(runId: Id<'run'>, at: number): void {
  runs.delete(runId);
  runs.set(runId, { startedAt: at, firstChunkAt: null, calls: [] });
  while (runs.size > MAX_TIMED_RUNS) runs.delete(runs.keys().next().value!);
}

/** Notes one model call of a timed run (others are ignored). */
export function noteRunModelCall(runId: Id<'run'> | null | undefined, call: RunModelCall): void {
  if (runId) runs.get(runId)?.calls.push(call);
}

/** Notes when the run's first chunk was published (the first only). */
export function noteRunFirstChunk(runId: Id<'run'>, at: number): void {
  const log = runs.get(runId);
  if (log && log.firstChunkAt === null) log.firstChunkAt = at;
}

/** What one `ai run` log line carries (codes and timings only, never content). */
export interface RunLogLine {
  runId: Id<'run'>;
  ms: number;
  firstChunkMs: number | null;
  calls: number;
  models: string[];
  callMs: number[];
  callOutcomes: ('ok' | 'error')[];
  inputTokens: number;
  outputTokens: number;
}

/** Ends timing a run and returns its log line, or null when it was not timed. */
export function finishRunLog(runId: Id<'run'>, at: number): RunLogLine | null {
  const log = runs.get(runId);
  if (!log) return null;
  runs.delete(runId);
  return {
    runId,
    ms: at - log.startedAt,
    firstChunkMs: log.firstChunkAt === null ? null : log.firstChunkAt - log.startedAt,
    calls: log.calls.length,
    models: [...new Set(log.calls.map((call) => call.model))],
    callMs: log.calls.map((call) => call.ms),
    callOutcomes: log.calls.map((call) => call.outcome),
    inputTokens: log.calls.reduce((sum, call) => sum + call.inputTokens, 0),
    outputTokens: log.calls.reduce((sum, call) => sum + call.outputTokens, 0),
  };
}
