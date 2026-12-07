// SPDX-License-Identifier: AGPL-3.0-only

// The re-seal sweep of stored credentials across workspaces, when both the direct format's key
// and envelope encryption are configured (key rotation): every secret in the direct format is
// re-sealed under envelope encryption with its own workspace's data key (each row in the
// workspace it names).
import { secrets, type Database, type Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { JobDefinition } from '@cophrase/server';
import { and, asc, count, gt, sql } from 'drizzle-orm';
import {
  encryptFor,
  openRow,
  resealSecret,
  SecretUnreadableError,
  type EnvelopeCipher,
  type SecretRef,
} from './secrets.ts';

/** Rows in the direct format (first ciphertext byte 1). */
const directFormat = sql`substring(${secrets.ciphertext} from 1 for 1) = '\\x01'::bytea`;

/** How many secrets are in the direct format (`createKeyCipher`). */
export async function countDirectFormatSecrets(db: Executor): Promise<number> {
  const [row] = await db.select({ n: count() }).from(secrets).where(directFormat);
  return Number(row?.n ?? 0);
}

export interface ResealOptions {
  /** Rows per batch. Default 100. */
  batchSize?: number;
  signal?: AbortSignal;
}

export interface ResealResult {
  /** Rows this run re-sealed into the envelope format. */
  resealed: number;
  /** Rows in the direct format that do not open (tampered or foreign); left as they were. */
  unreadable: number;
  /**
   * Rows that could not be re-sealed this run for another reason (a key not configured, a
   * database error); left for the next run.
   */
  blocked: number;
  /** Rows still in the direct format after the run (the unreadable ones included). */
  remaining: number;
}

/**
 * The re-seal sweep: re-seals every secret in the direct format under its organization's
 * data key, in id order and in batches. Resumable: a re-sealed row no longer matches, so a run
 * that stops part way continues where it left off; a row changed meanwhile is left to the
 * writer. One row's failure never halts the sweep: it is counted (`unreadable` or `blocked`)
 * and the sweep goes on with the next.
 */
export async function resealDirectFormatSecrets(
  db: Database,
  cipher: EnvelopeCipher,
  options: ResealOptions = {},
): Promise<ResealResult> {
  const batchSize = options.batchSize ?? 100;
  let resealed = 0;
  let unreadable = 0;
  let blocked = 0;
  let after = '';
  for (;;) {
    options.signal?.throwIfAborted();
    const rows = await db
      .select({
        id: secrets.id,
        organizationId: secrets.organizationId,
        owner: secrets.owner,
        kind: secrets.kind,
        ciphertext: secrets.ciphertext,
        keyVersion: secrets.keyVersion,
      })
      .from(secrets)
      .where(and(directFormat, gt(secrets.id, after as Id<'sec'>)))
      .orderBy(asc(secrets.id))
      .limit(batchSize);
    for (const row of rows) {
      options.signal?.throwIfAborted();
      const ref: SecretRef = {
        id: row.id,
        organizationId: row.organizationId,
        owner: row.owner as SecretRef['owner'],
        kind: row.kind,
      };
      try {
        const { value } = await openRow(db, cipher, ref, row);
        if (await resealSecret(db, await encryptFor(cipher, ref, value, db), row.ciphertext)) {
          resealed += 1;
        }
      } catch (error) {
        if (error instanceof SecretUnreadableError) unreadable += 1;
        else blocked += 1;
      }
    }
    if (rows.length < batchSize) break;
    after = rows[rows.length - 1]!.id;
  }
  return { resealed, unreadable, blocked, remaining: await countDirectFormatSecrets(db) };
}

/** Job kind of the re-seal sweep (mail module, envelope encryption only). */
export const RESEAL_SECRETS_JOB = 'mail.reseal_secrets';

/**
 * Runs at start and every 6 hours: re-seals direct-format secrets and says when none is left,
 * after which the direct-format key can be removed.
 */
export function resealSecretsJob(cipher: EnvelopeCipher): JobDefinition {
  return {
    schedule: { everyMs: 6 * 3_600_000 },
    async handle(ctx) {
      if (!cipher.direct) {
        const remaining = await countDirectFormatSecrets(ctx.db);
        if (remaining > 0) {
          ctx.log.warn(
            { remaining },
            'secrets in the direct format cannot be read: configure their key until the sweep finishes',
          );
        }
        return;
      }
      const result = await resealDirectFormatSecrets(ctx.db, cipher, { signal: ctx.signal });
      if (result.remaining === 0) {
        ctx.log.info({ ...result }, 'no secrets left in the direct format: its key can be removed');
      } else {
        ctx.log.warn({ ...result }, 'secrets in the direct format remain');
      }
    },
  };
}
