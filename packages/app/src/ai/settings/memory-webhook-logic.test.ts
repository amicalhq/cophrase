// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { ApiClientError } from '@cophrase/client';
import { describeAiError } from './api.ts';
import { CommandError, refusalInfo } from '../../command-error.ts';
import {
  canEmbed,
  embeddingChoices,
  extractErrorText,
  memoriesOn,
  memorySourceText,
  orderedFlags,
  signingSecretOf,
  tokensText,
  webhookCodeText,
  webhookStatusText,
  webhookTestText,
  webhookWarnings,
} from './memory-webhook-logic.ts';

describe('webhook text', () => {
  it('explains status codes and safe error codes', () => {
    expect(webhookCodeText('http_410')).toContain('gone');
    expect(webhookCodeText('http_503')).toBe('The receiver answered HTTP 503.');
    expect(webhookCodeText('timeout')).toContain('10 seconds');
    expect(webhookCodeText('blocked_address')).toContain('private');
    expect(webhookCodeText('something_new')).toBe('Failed (something_new).');
  });

  it('names the status', () => {
    expect(webhookStatusText({ status: 'ok' })).toBe('Working');
    expect(webhookStatusText({ status: 'failing' })).toBe('Failing');
    expect(webhookStatusText({ status: 'disabled' })).toBe('Turned off');
  });

  it('describes a test answer', () => {
    expect(webhookTestText({ ok: true, statusCode: 200, code: null, latencyMs: 12 })).toBe(
      'Delivered (HTTP 200, 12 ms).',
    );
    expect(webhookTestText({ ok: true, statusCode: null, code: null, latencyMs: null })).toBe(
      'Delivered.',
    );
    expect(webhookTestText({ ok: false, statusCode: 500, code: 'http_500', latencyMs: 8 })).toBe(
      'The receiver answered HTTP 500.',
    );
    expect(webhookTestText({ ok: false, statusCode: null, code: null, latencyMs: null })).toBe(
      'The test delivery failed.',
    );
  });

  it('warns about an Authorization header sent over http in the desktop app only', () => {
    const base = { url: 'http://localhost:9000/hook', hasAuthHeader: true };
    expect(webhookWarnings({ ...base, deployment: 'embedded' })[0]).toContain('in the clear');
    expect(webhookWarnings({ ...base, hasAuthHeader: false, deployment: 'embedded' })).toEqual([]);
    expect(
      webhookWarnings({ ...base, url: 'https://example.com/h', deployment: 'embedded' }),
    ).toEqual([]);
    // A server with a `remote` deployment refuses http: outright; the header is no longer the issue.
    expect(webhookWarnings({ ...base, deployment: 'remote' })[0]).toContain('only sends webhooks');
    expect(webhookWarnings({ ...base, deployment: undefined })).toEqual([]);
  });

  it('shows the signing secret only when the answer carries it', () => {
    expect(signingSecretOf({ signingSecret: 'whsec_x' })).toBe('whsec_x');
    expect(signingSecretOf({ signingSecretShown: true })).toBeNull();
    expect(signingSecretOf(null)).toBeNull();
  });
});

describe('semantic search choices', () => {
  it('lists the hints of the provider type and says which work', () => {
    const openai = embeddingChoices('openai');
    expect(openai.map((c) => c.model)).toEqual([
      'text-embedding-3-small',
      'text-embedding-3-large',
    ]);
    expect(openai.every((c) => c.fits)).toBe(true);
    expect(openai[0]?.note).toContain('1536');
    const compatible = embeddingChoices('openai_compatible');
    expect(compatible.find((c) => c.model === 'nomic-embed-text')?.fits).toBe(true);
    const bge = compatible.find((c) => c.model === 'bge-m3');
    expect(bge?.fits).toBe(false);
    expect(bge?.note).toContain('1024');
  });

  it('offers nothing for Anthropic, which cannot embed', () => {
    expect(canEmbed('anthropic')).toBe(false);
    expect(canEmbed('openai')).toBe(true);
    expect(embeddingChoices('anthropic')).toEqual([]);
  });

  it('writes token counts for people', () => {
    expect(tokensText(12_345)).toBe('12,345');
    expect(tokensText(2_500_000)).toBe('2.5 million');
  });
});

describe('memories', () => {
  it('puts the instruction warning first', () => {
    expect(orderedFlags(['contains_link', 'imperative', 'contains_contact'])).toEqual([
      'imperative',
      'contains_contact',
      'contains_link',
    ]);
    expect(orderedFlags([])).toEqual([]);
  });

  it('names where a memory came from', () => {
    expect(memorySourceText('sent_mail')).toBe('From your sent mail');
    expect(memorySourceText('chat')).toBe('From your chat with AI');
    expect(memorySourceText('user')).toBe('Added by you');
  });

  it('reads the on switch: on unless turned off', () => {
    expect(memoriesOn(null)).toBe(true);
    expect(memoriesOn(true)).toBe(true);
    expect(memoriesOn(false)).toBe(false);
  });

  it('answers each extraction refusal', () => {
    expect(extractErrorText('bad_request', 'nothing_to_read')).toContain('Send a few emails');
    expect(extractErrorText('capability_unavailable', 'not_configured')).toContain('AI settings');
    expect(extractErrorText('provider_error', undefined)).toContain('didn’t answer');
    expect(extractErrorText('bad_request', 'invalid_output')).toContain(
      'Nothing could be proposed',
    );
    expect(extractErrorText('internal', undefined)).toBe('Couldn’t read your mail. Try again.');
  });
});

describe('refusal codes', () => {
  const refused = (code: string, details: Record<string, unknown>) =>
    new CommandError({ code, message: 'refused', details } as never);

  it('reads the extra code from code, problem or reason', () => {
    expect(refusalInfo(refused('conflict', { code: 'not_acknowledged' })).reason).toBe(
      'not_acknowledged',
    );
    expect(refusalInfo(refused('bad_request', { problem: 'nothing_to_read' })).reason).toBe(
      'nothing_to_read',
    );
    expect(refusalInfo(refused('bad_request', { reason: 'not_https' })).reason).toBe('not_https');
    expect(refusalInfo(refused('bad_request', {})).reason).toBeUndefined();
  });

  it('describes the semantic search, webhook and memory refusals', () => {
    expect(describeAiError(refused('conflict', { code: 'not_acknowledged' }))).toContain(
      'Turn on semantic search',
    );
    expect(describeAiError(refused('bad_request', { code: 'unsupported_model' }))).toContain('768');
    expect(describeAiError(refused('bad_request', { code: 'provider_auth' }))).toContain('key');
    expect(describeAiError(refused('bad_request', { reason: 'blocked_address' }))).toContain(
      'private',
    );
    expect(describeAiError(refused('conflict', { code: 'webhook_limit' }))).toContain('20');
    expect(describeAiError(refused('conflict', { code: 'memory_limit' }))).toContain('100');
    expect(describeAiError(refused('rate_limited', {}))).toContain('Too many requests');
  });

  it('reads the code of a REST error too', () => {
    const error = new ApiClientError({
      status: 429,
      code: 'rate_limited',
      message: 'slow down',
    });
    expect(describeAiError(error)).toContain('Too many requests');
  });
});
