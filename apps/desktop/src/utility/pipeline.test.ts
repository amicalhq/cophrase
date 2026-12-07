// SPDX-License-Identifier: AGPL-3.0-only

// Pausing the built-in server's background work: the full runner stops and a runner with only
// the send job and the kinds the options name takes over; resuming swaps them back.
import type { InProcessDispatcher, JobDefinition, JobRunner } from '@cophrase/server';
import { describe, expect, it } from 'vitest';
import { SEND_JOB_KIND, createPipeline, readOnlyWhile } from './pipeline.ts';

function fakeRunners() {
  const runners: Array<{ kinds: string[]; started: number; stopped: number }> = [];
  const createRunner = (jobs: Record<string, JobDefinition>): JobRunner => {
    const entry = { kinds: Object.keys(jobs).sort(), started: 0, stopped: 0 };
    runners.push(entry);
    return {
      workerId: 'w',
      running: 0,
      start: () => {
        entry.started += 1;
        return Promise.resolve();
      },
      stop: () => {
        entry.stopped += 1;
        return Promise.resolve();
      },
      drain: () => Promise.resolve(0),
      alive: () => true,
    };
  };
  return { runners, createRunner };
}

const job: JobDefinition = { handle: () => Promise.resolve() };
const jobs = Object.fromEntries(
  ['mail.sync', 'ai.pipeline', 'sample.archive', 'mail.send'].map((k) => [k, job]),
);

describe('the built-in pipeline', () => {
  it('pauses to the send job alone when the options name no kinds', () => {
    const { runners, createRunner } = fakeRunners();
    createPipeline({ jobs, createRunner });
    expect(runners[1]!.kinds).toEqual([SEND_JOB_KIND]);
  });

  it('runs everything, pauses to the kinds that run while paused, and resumes', async () => {
    const { runners, createRunner } = fakeRunners();
    const pipeline = createPipeline({ jobs, createRunner, runWhilePaused: ['sample.archive'] });
    const [full, paused] = runners;
    expect(paused!.kinds).toEqual(['mail.send', 'sample.archive']);
    await pipeline.start();
    expect(full!.started).toBe(1);
    expect(paused!.started).toBe(0);

    await pipeline.pause();
    await pipeline.pause();
    expect(pipeline.paused).toBe(true);
    expect(full!.stopped).toBe(1);
    expect(paused!.started).toBe(1);

    await pipeline.resume();
    expect(pipeline.paused).toBe(false);
    expect(paused!.stopped).toBe(1);
    expect(full!.started).toBe(2);
  });

  it('starts paused after a restart while paused', async () => {
    const { runners, createRunner } = fakeRunners();
    const pipeline = createPipeline({ jobs, createRunner, paused: true });
    await pipeline.start();
    expect(runners[0]!.started).toBe(0);
    expect(runners[1]!.started).toBe(1);
    await pipeline.stop();
    expect(runners[1]!.stopped).toBe(1);
  });
});

describe('pages while background work is paused', () => {
  it('read, and their changes are refused until it resumes', async () => {
    const seen: string[] = [];
    const dispatcher = {
      request: (request: { method: string; path: string }) => {
        seen.push(`${request.method} ${request.path}`);
        return Promise.resolve({ status: 200, headers: {}, body: null });
      },
      blob: () => Promise.reject(new Error('unused')),
      subscribe: () => () => {},
    } as unknown as InProcessDispatcher;
    let paused = true;
    const page = readOnlyWhile(dispatcher, () => paused);
    expect((await page.request({ method: 'GET', path: '/v1/session' })).status).toBe(200);
    const refused = await page.request({ method: 'POST', path: '/v1/commands', body: {} });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ details: { reason: 'paused' } });
    const worded = readOnlyWhile(dispatcher, () => paused, { message: 'Wait.', reason: 'sample' });
    expect((await worded.request({ method: 'POST', path: '/v1/x', body: {} })).body).toMatchObject({
      message: 'Wait.',
      details: { reason: 'sample' },
    });
    paused = false;
    expect((await page.request({ method: 'POST', path: '/v1/commands', body: {} })).status).toBe(
      200,
    );
    expect(seen).toEqual(['GET /v1/session', 'POST /v1/commands']);
  });
});
