// SPDX-License-Identifier: AGPL-3.0-only

// N concurrent commands on Postgres: the feed returns every seq, and a follower polling the
// feed while the commands commit never skips one.
import { DEMO_COMMANDS, type ChangesResponse } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DRIVERS,
  createTestApp,
  createTestDatabase,
  getJson,
  sendCommand,
  type TestApp,
} from './helpers.ts';

const N = 30;

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`concurrent commands on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let server: TestApp;

    beforeAll(async () => {
      handle = await createTestDatabase(driver);
      server = await createTestApp(handle);
    });
    afterAll(async () => {
      await server?.app.close();
      await handle?.close();
    });

    it(`returns all ${N} seqs with no gaps, also to a follower polling during the writes`, async () => {
      const { app } = server;
      let done = false;
      const followed: string[] = [];
      const follower = (async () => {
        let cursor = '0';
        for (;;) {
          const finished = done;
          const { status, body } = await getJson<ChangesResponse>(
            app,
            `/v1/changes?cursor=${cursor}&limit=7`,
          );
          expect(status).toBe(200);
          followed.push(...body.changes.map((change) => change.seq));
          cursor = body.cursor;
          if (finished && !body.hasMore) return;
          if (!body.hasMore) await new Promise((resolve) => setTimeout(resolve, 2));
        }
      })();

      const responses = await Promise.all(
        Array.from({ length: N }, (_, i) =>
          sendCommand(app, DEMO_COMMANDS.create, { id: newId('dmn'), text: `note ${i}` }),
        ),
      );
      done = true;
      await follower;

      const commandSeqs = responses.map((response) => {
        expect(response.body.status).toBe('applied');
        return response.body.status === 'applied' ? BigInt(response.body.seq!) : 0n;
      });
      const sorted = [...commandSeqs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      expect(new Set(sorted).size).toBe(N);
      expect(sorted.at(-1)! - sorted[0]!).toBe(BigInt(N - 1));

      const feed: string[] = [];
      let cursor = '0';
      for (;;) {
        const { body } = await getJson<ChangesResponse>(app, `/v1/changes?cursor=${cursor}`);
        feed.push(...body.changes.map((change) => change.seq));
        cursor = body.cursor;
        if (!body.hasMore) break;
      }
      expect(feed).toEqual(sorted.map(String));
      expect(followed).toEqual(feed);
    });
  });
}
