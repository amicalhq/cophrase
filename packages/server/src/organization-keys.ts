// SPDX-License-Identifier: AGPL-3.0-only

// Per-organization data keys for envelope encryption.
// Each organization has one random 256-bit data key in `public.organization_keys`, wrapped by the
// key provider under the current master key with the organization id as additional data. The
// key is created on first use by an insert that loses gracefully to a concurrent one, unwrapped
// keys are cached in memory for a short time, master key rotation re-wraps the rows (never the
// secrets sealed under them), and deleting an organization destroys its key first.
import {
  insideTransaction,
  organizationKeys,
  secrets,
  type Database,
  type Executor,
  organizationScope,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { and, asc, count, eq, gt, ne, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import type { EventHub } from './events.ts';
import type { JobDefinition } from './jobs.ts';
import { KeyUnavailableError, type KeyProvider } from './key-provider.ts';

/** An organization's unwrapped data key and its generation (`secrets.key_version`). */
export interface OrganizationDataKey {
  key: Uint8Array;
  generation: number;
}

export interface OrganizationKeysOptions {
  provider: KeyProvider;
  /** How long an unwrapped key stays in memory. Default 5 minutes. */
  cacheTtlMs?: number;
  /** Most keys kept in memory at once (oldest dropped first). Default 1000. */
  maxCached?: number;
  now?: () => number;
}

interface CachedKey extends OrganizationDataKey {
  expiresAt: number;
}

/** The wrap's additional data: the organization id, so a wrapped key cannot change owner. */
function wrapAad(organizationId: Id<'org'>): Uint8Array {
  return new Uint8Array(Buffer.from(organizationId, 'utf8'));
}

export class OrganizationKeys {
  readonly #options: OrganizationKeysOptions;
  readonly #cache = new Map<Id<'org'>, CachedKey>();
  readonly #inflight = new Map<string, Promise<OrganizationDataKey | undefined>>();
  /** Bumped by `forget`: a load that started before it does not fill the cache. */
  #epoch = 0;
  #db: Database | undefined;
  #control: Pick<EventHub, 'publishControl' | 'onControl'> | undefined;

  constructor(options: OrganizationKeysOptions) {
    this.#options = options;
  }

  get provider(): KeyProvider {
    return this.#options.provider;
  }

  /** Binds to the server's database (the platform module does this at startup). */
  attach(db: Database): void {
    if (this.#db && this.#db !== db) {
      throw new Error('The organization keys are attached to another database');
    }
    this.#db = db;
  }

  get db(): Database {
    if (!this.#db) throw new Error('The organization keys are not attached to a database');
    return this.#db;
  }

  /**
   * The organization's data key, created when it has none. `db` is the executor to use (a
   * transaction in progress); default the attached database. Keys read inside a transaction
   * are not cached, since the transaction may still roll back.
   */
  async current(organizationId: Id<'org'>, db?: Executor): Promise<OrganizationDataKey> {
    const key = await this.#load(organizationId, db, true);
    if (!key) throw new Error('The organization data key was not created');
    return key;
  }

  /** The organization's data key, or undefined when it has none (never created, or destroyed). */
  find(organizationId: Id<'org'>, db?: Executor): Promise<OrganizationDataKey | undefined> {
    return this.#load(organizationId, db, false);
  }

  /**
   * Destroys the organization's data key together with its `secrets` rows, in one transaction
   * (call first when deleting an organization). The cached key is dropped after the commit, so a
   * concurrent read cannot cache it again from a row not yet deleted. Inside a caller's
   * transaction (`db`), call `forget` again once that one commits. Every other process drops
   * its cached copy at once too, through the event fan-out (`announceThrough`). True when a key
   * was removed.
   */
  async destroy(organizationId: Id<'org'>, db?: Executor): Promise<boolean> {
    const removed = await destroyOrganizationKey(db ?? this.db, organizationId);
    this.forget(organizationId);
    this.#control?.publishControl(organizationId, 'organization_key_destroyed');
    return removed;
  }

  /**
   * Tells every process of a destroyed key, and drops this process's cached key when another
   * process destroys one (the platform module does this at startup). Returns the unsubscribe.
   */
  announceThrough(control: Pick<EventHub, 'publishControl' | 'onControl'>): () => void {
    this.#control = control;
    return control.onControl((organizationId, note) => {
      if (note === 'organization_key_destroyed') this.forget(organizationId);
    });
  }

  /** Drops the organization's cached key. */
  forget(organizationId: Id<'org'>): void {
    this.#epoch += 1;
    this.#cache.delete(organizationId);
    this.#inflight.delete(`${organizationId}:create`);
    this.#inflight.delete(`${organizationId}:find`);
  }

  /** Re-wraps every data key not under the current master key (see `rewrapOrganizationKeys`). */
  rewrap(options: RewrapOptions = {}, db?: Executor): Promise<RewrapResult> {
    return rewrapOrganizationKeys(db ?? this.db, this.provider, options);
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  #cached(organizationId: Id<'org'>): OrganizationDataKey | undefined {
    const entry = this.#cache.get(organizationId);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.#now()) {
      this.#cache.delete(organizationId);
      return undefined;
    }
    return { key: entry.key, generation: entry.generation };
  }

  #remember(organizationId: Id<'org'>, value: OrganizationDataKey): void {
    this.#cache.delete(organizationId);
    const max = this.#options.maxCached ?? 1000;
    while (this.#cache.size >= max) {
      const oldest = this.#cache.keys().next();
      if (oldest.done) break;
      this.#cache.delete(oldest.value);
    }
    this.#cache.set(organizationId, {
      ...value,
      expiresAt: this.#now() + (this.#options.cacheTtlMs ?? 5 * 60_000),
    });
  }

  #load(
    organizationId: Id<'org'>,
    db: Executor | undefined,
    create: boolean,
  ): Promise<OrganizationDataKey | undefined> {
    const cached = this.#cached(organizationId);
    if (cached) return Promise.resolve(cached);
    const executor = db ?? this.db;
    // Inside a transaction the result may roll back: neither cached nor shared.
    if (insideTransaction()) return this.#read(organizationId, executor, create);
    const flight = `${organizationId}:${create ? 'create' : 'find'}`;
    const pending = this.#inflight.get(flight);
    if (pending) return pending;
    const epoch = this.#epoch;
    const promise = this.#read(organizationId, executor, create)
      .then((value) => {
        if (value && epoch === this.#epoch) this.#remember(organizationId, value);
        return value;
      })
      .finally(() => {
        if (this.#inflight.get(flight) === promise) this.#inflight.delete(flight);
      });
    this.#inflight.set(flight, promise);
    return promise;
  }

  async #read(
    organizationId: Id<'org'>,
    db: Executor,
    create: boolean,
  ): Promise<OrganizationDataKey | undefined> {
    const aad = wrapAad(organizationId);
    const select = () =>
      db
        .select({
          generation: organizationKeys.generation,
          wrappedKey: organizationKeys.wrappedKey,
          masterKeyVersion: organizationKeys.masterKeyVersion,
        })
        .from(organizationKeys)
        .where(organizationScope(organizationId).where(organizationKeys));
    let [row] = await select();
    if (!row && create) {
      const dataKey = new Uint8Array(randomBytes(32));
      const wrapped = await this.provider.wrap(dataKey, aad);
      const inserted = await db
        .insert(organizationKeys)
        .values(
          organizationScope(organizationId).values({
            wrappedKey: wrapped.wrapped,
            masterKeyVersion: wrapped.masterKeyVersion,
          }),
        )
        .onConflictDoNothing({ target: organizationKeys.organizationId })
        .returning({ generation: organizationKeys.generation });
      if (inserted[0]) return { key: dataKey, generation: inserted[0].generation };
      // Another process created it first: use theirs. Inside a transaction this needs READ
      // COMMITTED (the default): under REPEATABLE READ or SERIALIZABLE Postgres refuses the
      // conflicting insert with a serialization error, which the caller retries.
      [row] = await select();
    }
    if (!row) return undefined;
    const key = await this.provider.unwrap(
      { masterKeyVersion: row.masterKeyVersion, wrapped: row.wrappedKey },
      aad,
    );
    return { key, generation: row.generation };
  }
}

/**
 * Organization keys over a key provider (`createEnvKeyProvider` or another `KeyProvider`), or
 * undefined without one.
 */
export function createOrganizationKeys(
  provider: KeyProvider | undefined,
  options: Omit<OrganizationKeysOptions, 'provider'> = {},
): OrganizationKeys | undefined {
  return provider ? new OrganizationKeys({ ...options, provider }) : undefined;
}

/**
 * Deletes the organization's data key row and its `secrets` rows in one transaction (a savepoint
 * inside a caller's). Prefer `OrganizationKeys.destroy`, which also drops the cached key. True
 * when a key was removed.
 */
export function destroyOrganizationKey(db: Executor, organizationId: Id<'org'>): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .delete(organizationKeys)
      .where(organizationScope(organizationId).where(organizationKeys))
      .returning({ organizationId: organizationKeys.organizationId });
    await tx.delete(secrets).where(organizationScope(organizationId).where(secrets));
    return rows.length > 0;
  });
}

export interface RewrapOptions {
  /** Rows per batch. Default 100. */
  batchSize?: number;
  signal?: AbortSignal;
}

export interface RewrapResult {
  /** Keys re-wrapped under the current master key by this run. */
  rewrapped: number;
  /** Keys that did not open (their master key version is gone or wrong); left as they were. */
  failed: number;
  /** Keys still under another master key version after the run. */
  remaining: number;
}

/**
 * Master key rotation: re-wraps every data key whose master key version is not the current one.
 * Secret rows are not touched (the data keys do not change). Resumable: a re-wrapped row no
 * longer matches, so a run that stops part way continues where it left off. A row is updated
 * only while it still has the version it was read with.
 */
export async function rewrapOrganizationKeys(
  db: Executor,
  provider: KeyProvider,
  options: RewrapOptions = {},
): Promise<RewrapResult> {
  const batchSize = options.batchSize ?? 100;
  await provider.refresh?.();
  const current = provider.currentVersion();
  let rewrapped = 0;
  let failed = 0;
  let after = '';
  for (;;) {
    options.signal?.throwIfAborted();
    const rows = await db
      .select({
        organizationId: organizationKeys.organizationId,
        wrappedKey: organizationKeys.wrappedKey,
        masterKeyVersion: organizationKeys.masterKeyVersion,
      })
      .from(organizationKeys)
      .where(
        and(
          ne(organizationKeys.masterKeyVersion, current),
          gt(organizationKeys.organizationId, after as Id<'org'>),
        ),
      )
      .orderBy(asc(organizationKeys.organizationId))
      .limit(batchSize);
    for (const row of rows) {
      options.signal?.throwIfAborted();
      const aad = wrapAad(row.organizationId);
      let dataKey: Uint8Array;
      try {
        dataKey = await provider.unwrap(
          { masterKeyVersion: row.masterKeyVersion, wrapped: row.wrappedKey },
          aad,
        );
      } catch (error) {
        if (!(error instanceof KeyUnavailableError)) throw error;
        failed += 1;
        continue;
      }
      const wrapped = await provider.wrap(dataKey, aad);
      const updated = await db
        .update(organizationKeys)
        .set({
          wrappedKey: wrapped.wrapped,
          masterKeyVersion: wrapped.masterKeyVersion,
          updatedAt: sql`now()`,
        })
        .where(
          organizationScope(row.organizationId).where(
            organizationKeys,
            eq(organizationKeys.masterKeyVersion, row.masterKeyVersion),
          ),
        )
        .returning({ organizationId: organizationKeys.organizationId });
      rewrapped += updated.length;
    }
    if (rows.length < batchSize) break;
    after = rows[rows.length - 1]!.organizationId;
  }
  const [left] = await db
    .select({ n: count() })
    .from(organizationKeys)
    .where(ne(organizationKeys.masterKeyVersion, current));
  return { rewrapped, failed, remaining: Number(left?.n ?? 0) };
}

/** Job kind of the master key rotation (platform module). */
export const REWRAP_ORGANIZATION_KEYS_JOB = 'platform.rewrap_organization_keys';

/**
 * Runs at start and every 6 hours: after a master key rotation (a new current master key and a
 * restart, or a new primary version in the key service) it re-wraps the data keys and says when
 * none is left under an old version, so the old master key can be removed.
 */
export function rewrapOrganizationKeysJob(keys: OrganizationKeys): JobDefinition {
  return {
    schedule: { everyMs: 6 * 3_600_000 },
    async handle(ctx) {
      const result = await rewrapOrganizationKeys(ctx.db, keys.provider, { signal: ctx.signal });
      const current = keys.provider.currentVersion();
      if (result.failed > 0 || result.remaining > 0) {
        ctx.log.warn(
          { ...result, masterKeyVersion: current, keyProvider: keys.provider.id },
          'organization keys under an old master key remain; keep that master key version available',
        );
      } else if (result.rewrapped > 0) {
        ctx.log.info(
          { ...result, masterKeyVersion: current, keyProvider: keys.provider.id },
          'organization keys re-wrapped; no key is left under an older master key',
        );
      }
    },
  };
}
