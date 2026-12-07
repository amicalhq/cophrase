// SPDX-License-Identifier: AGPL-3.0-only

// The Pub/Sub token verifier's key fetching: at most one fetch a minute whatever happens (unknown
// keys, failures, non-OK answers), at least five minutes of caching, and a fetch that hangs gives
// up after five seconds.
import { PubSubPushFake } from '@cophrase/mail-providers/push/fakes';
import { describe, expect, it } from 'vitest';
import { OidcVerifier } from '../src/push/oidc.ts';

const AUDIENCE = 'https://mail.example.test/v1/push/gmail';
const ACCOUNT = 'push@project.iam.gserviceaccount.com';

function setup(serve: (pubsub: PubSubPushFake) => typeof globalThis.fetch) {
  let now = Date.parse('2026-11-10T12:00:00Z');
  const pubsub = new PubSubPushFake({
    endpoint: AUDIENCE,
    audience: AUDIENCE,
    serviceAccount: ACCOUNT,
    now: () => now,
  });
  let fetches = 0;
  const inner = serve(pubsub);
  const verifier = new OidcVerifier({
    jwksUrl: pubsub.jwksUrl,
    audience: AUDIENCE,
    email: ACCOUNT,
    now: () => now,
    fetch: (input, init) => {
      fetches += 1;
      return inner(input, init);
    },
  });
  return {
    pubsub,
    verifier,
    fetches: () => fetches,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('OIDC key fetching', () => {
  it('verifies with fetched keys and refetches an unknown key at most once a minute', async () => {
    const t = setup((pubsub) => pubsub.fetch);
    expect(await t.verifier.verify(t.pubsub.token())).toEqual({ ok: true });
    const unknown = t.pubsub.token({ header: { kid: 'rotated' } });
    for (let i = 0; i < 5; i += 1) {
      expect(await t.verifier.verify(unknown)).toEqual({ ok: false, reason: 'unknown_key' });
    }
    expect(t.fetches()).toBe(1);
    t.advance(61_000);
    await t.verifier.verify(unknown);
    expect(t.fetches()).toBe(2);
  });

  it('a failing or non-OK key endpoint is asked at most once a minute', async () => {
    for (const fail of [
      () => Promise.reject(new TypeError('fetch failed')),
      () => Promise.resolve(new Response('busy', { status: 503 })),
    ]) {
      const t = setup(() => fail);
      for (let i = 0; i < 5; i += 1) {
        expect(await t.verifier.verify(t.pubsub.token())).toEqual({
          ok: false,
          reason: 'keys_unavailable',
        });
      }
      expect(t.fetches()).toBe(1);
      t.advance(61_000);
      await t.verifier.verify(t.pubsub.token());
      expect(t.fetches()).toBe(2);
    }
  });

  it('caches keys for at least five minutes, even with max-age=0', async () => {
    const t = setup((pubsub) => async (input, init) => {
      const response = await pubsub.fetch(input, init);
      return new Response(await response.text(), {
        status: 200,
        headers: { 'cache-control': 'max-age=0' },
      });
    });
    expect(await t.verifier.verify(t.pubsub.token())).toEqual({ ok: true });
    t.advance(4 * 60_000);
    expect(await t.verifier.verify(t.pubsub.token())).toEqual({ ok: true });
    expect(t.fetches()).toBe(1);
    t.advance(2 * 60_000);
    expect(await t.verifier.verify(t.pubsub.token())).toEqual({ ok: true });
    expect(t.fetches()).toBe(2);
  });

  it('gives up on a hung key endpoint after five seconds', async () => {
    const t = setup(
      () => (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const started = Date.now();
    expect(await t.verifier.verify(t.pubsub.token())).toEqual({
      ok: false,
      reason: 'keys_unavailable',
    });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(4500);
    expect(elapsed).toBeLessThan(8000);
  }, 15_000);
});
