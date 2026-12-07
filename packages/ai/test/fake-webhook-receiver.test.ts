// SPDX-License-Identifier: AGPL-3.0-only

// The fake webhook target: records requests, answers scripted statuses in order, redirects without
// following, answers slowly or never, sends large bodies, and checks signatures.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FakeWebhookReceiver,
  verifyWebhookSignature,
  webhookSignature,
} from '../src/testing/index.ts';

describe('FakeWebhookReceiver', () => {
  let receiver: FakeWebhookReceiver;

  beforeEach(async () => {
    receiver = await FakeWebhookReceiver.start();
  });
  afterEach(async () => {
    await receiver.close();
  });

  const post = (body: string, headers: Record<string, string> = {}, init: RequestInit = {}) =>
    fetch(receiver.url('/hook?x=1'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
      redirect: 'manual',
      ...init,
    });

  it('records each request and answers 200 by default', async () => {
    expect(receiver.url()).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/hook$/);
    const response = await post('{"a":1}', { 'Webhook-Id': 'dlv_1' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{}');
    expect(receiver.requests).toHaveLength(1);
    expect(receiver.requests[0]).toMatchObject({
      method: 'POST',
      path: '/hook?x=1',
      body: '{"a":1}',
    });
    expect(receiver.requests[0]!.headers['webhook-id']).toBe('dlv_1');
    expect(receiver.received('/hook?x=1')).toHaveLength(1);
    expect(receiver.received('/other')).toEqual([]);
  });

  it('answers scripted statuses in order, then the sticky one', async () => {
    receiver.replies({ status: 503 }, { status: 429, headers: { 'retry-after': '2' } });
    receiver.always({ status: 410 });
    const statuses: number[] = [];
    let retryAfter: string | null = null;
    for (let i = 0; i < 4; i += 1) {
      const response = await post('{}');
      statuses.push(response.status);
      if (response.status === 429) retryAfter = response.headers.get('retry-after');
      await response.text();
    }
    expect(statuses).toEqual([503, 429, 410, 410]);
    expect(retryAfter).toBe('2');
  });

  it('redirects without the client following', async () => {
    receiver.reply({ redirect: 'http://169.254.169.254/latest/meta-data' });
    const response = await post('{}');
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('http://169.254.169.254/latest/meta-data');
    expect(receiver.requests).toHaveLength(1);
  });

  it('answers slowly or never, so client timeouts fire', async () => {
    receiver.replies({ delayMs: 2_000 }, { hang: true });
    await expect(post('{}', {}, { signal: AbortSignal.timeout(50) })).rejects.toThrow();
    await expect(post('{}', {}, { signal: AbortSignal.timeout(50) })).rejects.toThrow();
    await receiver.waitFor(2);
    expect(receiver.requests).toHaveLength(2);
  });

  it('sends a large body on request', async () => {
    receiver.reply({ bodyBytes: 200_000 });
    const response = await post('{}');
    expect((await response.arrayBuffer()).byteLength).toBe(200_000);
  });

  it('waits for requests and times out when they do not come', async () => {
    const waiting = receiver.waitFor(2, 2_000);
    await (await post('1')).text();
    await (await post('2')).text();
    await waiting;
    await expect(receiver.waitFor(3, 20)).rejects.toThrow('2 of 3 requests');
    receiver.reset();
    expect(receiver.requests).toEqual([]);
  });

  it('checks signatures over id, timestamp and body', async () => {
    const secret = 'whsec_test_secret';
    const body = '{"type":"automation.step"}';
    const signature = webhookSignature(secret, 'dlv_1', 1_793_000_000, body);
    expect(signature).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);
    await (
      await post(body, {
        'Webhook-Id': 'dlv_1',
        'Webhook-Timestamp': '1793000000',
        'Webhook-Signature': signature,
      })
    ).text();
    const [request] = receiver.requests;
    expect(verifyWebhookSignature(request!, secret)).toBe(true);
    expect(verifyWebhookSignature(request!, 'another secret')).toBe(false);
    expect(verifyWebhookSignature({ ...request!, body: `${body} ` }, secret)).toBe(false);
    expect(verifyWebhookSignature({ ...request!, headers: {} }, secret)).toBe(false);
  });
});
