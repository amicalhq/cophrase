// SPDX-License-Identifier: AGPL-3.0-only

// Child process for the crash test: writes 50-row transactions to a PGlite data directory as
// fast as it can and prints the highest committed id after each commit, until it is killed.
// It exits on its own when its parent goes away (stdin closes) or after MAX_ROWS rows, so a
// failed test can never leave it writing to disk.
import { sql } from 'drizzle-orm';
import { createDatabase } from '../../src/database.ts';
import { writeBatch } from '../../src/lanes.ts';

const dataDir = process.argv[2];
if (!dataDir) throw new Error('usage: crash-writer.ts <dataDir>');
const MAX_ROWS = 50_000;
process.stdin.resume();
process.stdin.on('close', () => process.exit(2));
const handle = await createDatabase({ dataDir });
await handle.db.execute(
  sql`create table if not exists crash_rows (id bigint primary key, payload text not null)`,
);
const result: unknown = await handle.db.execute(
  sql`select coalesce(max(id), 0) as max from crash_rows`,
);
const [last] = (result as { rows: { max: string | number }[] }).rows;
process.stdout.write('ready\n');
const first = Number(last?.max ?? 0) + 1;
for (let next = first; next < first + MAX_ROWS; next += 50) {
  await writeBatch(handle.db, async (tx) => {
    await tx.execute(sql`
      insert into crash_rows
      select g, repeat(md5(g::text), 16) from generate_series(${next}::bigint, ${next + 49}::bigint) g`);
  });
  process.stdout.write(`${next + 49}\n`);
}
await handle.close();
process.exit(3);
