// SPDX-License-Identifier: AGPL-3.0-only

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { openEmbeddedDatabase } from '../src/embedded.ts';

const rows = <T>(result: unknown) => (result as { rows: T[] }).rows;
const writer = fileURLToPath(new URL('./fixtures/crash-writer.ts', import.meta.url));

const children = new Set<ChildProcess>();
afterEach(() => {
  // A test that failed or timed out must not leave a writer behind.
  for (const child of children) child.kill('SIGKILL');
  children.clear();
});

/** Starts the writer, waits for `commits` committed batches, then kills it with SIGKILL. */
function writeUntilKilled(dataDir: string, commits: number): Promise<number> {
  return new Promise((resolve, reject) => {
    // stdin is a pipe so the writer exits if this process dies.
    const child = spawn(process.execPath, [writer, dataDir], { stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(child);
    let committed = 0;
    let seen = 0;
    let buffered = '';
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.stdout.on('data', (chunk: Buffer) => {
      buffered += chunk.toString();
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const line of lines) {
        if (line === 'ready') continue;
        committed = Math.max(committed, Number(line));
        seen += 1;
        if (seen === commits) child.kill('SIGKILL');
      }
    });
    child.on('exit', (code, signal) => {
      children.delete(child);
      if (signal === 'SIGKILL') resolve(committed);
      else reject(new Error(`writer exited with ${code}: ${stderr}`));
    });
  });
}

describe('kill -9 during writes', () => {
  it('loses nothing that was committed', async () => {
    const dataDir = join(mkdtempSync(join(tmpdir(), 'cophrase-crash-')), 'pglite');
    try {
      let expected = 0;
      // Twice: the second run writes into a directory that already went through a crash.
      for (const commits of [40, 25]) {
        const killedAt = await writeUntilKilled(dataDir, commits);
        expect(killedAt).toBeGreaterThan(expected);
        expected = killedAt;
        const opened = await openEmbeddedDatabase({ dataDir, modules: [] });
        try {
          // The crashed directory passes the integrity check: no rebuild.
          expect(opened.recovery).toBeUndefined();
          const [row] = rows<{ count: number; max: string | number | null }>(
            await opened.handle.db.execute(
              sql`select count(*)::int as count, max(id) as max from crash_rows where id <= ${expected}`,
            ),
          );
          expect(row).toEqual({ count: expected, max: expect.anything() as unknown });
          expect(Number(row!.max)).toBe(expected);
        } finally {
          await opened.handle.close();
        }
      }
    } finally {
      for (const child of children) child.kill('SIGKILL');
      rmSync(join(dataDir, '..'), { recursive: true, force: true });
    }
  }, 180_000);
});
