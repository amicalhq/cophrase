// SPDX-License-Identifier: AGPL-3.0-only

import {
  AI_COMMANDS,
  type CapabilitiesResponse,
  type Transport,
  type TransportRequest,
  type TransportResponse,
} from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { createApiClient } from '../api.ts';
import {
  aiConsentOf,
  isConsentRequired,
  processorsText,
  reportAiOutput,
  setAiConsent,
} from './consent.ts';
import { aiErrorText } from './describe.ts';

function recording(result: unknown) {
  const sent: TransportRequest[] = [];
  const transport: Transport = {
    request(request) {
      sent.push(request);
      const { id } = request.body as { id: string };
      return Promise.resolve({
        status: 200,
        headers: {},
        body: { id, status: 'applied', result },
      } as TransportResponse);
    },
    subscribe: () => () => {},
    blobUrl: (path) => path,
  };
  return { api: createApiClient(transport), sent };
}

const capabilities = (ai: unknown): CapabilitiesResponse => ({
  apiVersion: 1,
  minClientVersion: 1,
  deployment: 'remote',
  capabilities: ai === undefined ? {} : { ai: ai as CapabilitiesResponse['capabilities'][string] },
  features: {},
});

const ai = {
  version: 1,
  runsWhileClosed: true,
  localModels: false,
  semanticSearch: false,
  webhookSubscriptions: true,
};

describe('the AI consent', () => {
  it('reads the consent from the ai capability, or null without one', () => {
    expect(
      aiConsentOf(
        capabilities({ ...ai, consent: { acknowledgedAt: null, processors: ['OpenAI'] } }),
      ),
    ).toEqual({ acknowledgedAt: null, processors: ['OpenAI'] });
    expect(aiConsentOf(capabilities(ai))).toBeNull();
    expect(aiConsentOf(capabilities(undefined))).toBeNull();
    expect(aiConsentOf(undefined)).toBeNull();
  });

  it('sends ai.consent.set, and knows its refusal code', async () => {
    const { api, sent } = recording({ acknowledgedAt: '2026-11-22T10:00:00.000Z' });
    expect(await setAiConsent(api, true)).toEqual({
      ok: true,
      result: { acknowledgedAt: '2026-11-22T10:00:00.000Z' },
    });
    expect(sent[0]!.body).toMatchObject({
      type: AI_COMMANDS.setConsent,
      payload: { agreed: true },
    });
    expect(isConsentRequired('consent_required')).toBe(true);
    expect(isConsentRequired('not_configured')).toBe(false);
    expect(aiErrorText('consent_required')).toMatch(/agree/);
  });

  it('names the processors in a sentence', () => {
    expect(processorsText([])).toBe('your AI provider');
    expect(processorsText(['Anthropic'])).toBe('Anthropic');
    expect(processorsText(['OpenAI', 'Anthropic'])).toBe('OpenAI and Anthropic');
    expect(processorsText(['A', 'B', 'C'])).toBe('A, B and C');
  });
});

describe('reports of AI output', () => {
  it('sends the run id, the reason and a trimmed note only', async () => {
    const { api, sent } = recording({ reportedAt: '2026-11-22T10:00:00.000Z' });
    const runId = newId('run');
    expect(
      await reportAiOutput(api, { runId, reason: 'inaccurate', note: '  wrong date ' }),
    ).toEqual({ ok: true, result: { reportedAt: '2026-11-22T10:00:00.000Z' } });
    await reportAiOutput(api, { runId, reason: 'other', note: '   ' });
    expect(sent.map((r) => (r.body as { type: string; payload: unknown }).payload)).toEqual([
      { runId, reason: 'inaccurate', note: 'wrong date' },
      { runId, reason: 'other' },
    ]);
  });
});
