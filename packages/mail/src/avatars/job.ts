// SPDX-License-Identifier: AGPL-3.0-only

// The `mail.avatars` job, one per workspace (keyed by `organizationId`). Ingest makes it due
// when new map entries arrive (src/avatars/ingest.ts); each run queues its successor for the
// next due entry or index refresh, at most 15 minutes ahead, and the mail scheduler recreates a
// lost one. A run, per user with mailboxes in the workspace:
//
// 1. Reads the privacy switches. A switch turned on makes the entries that never asked it due; a
//    switch turned off makes its found entries due (another source may answer) and drops them
//    from the feed. With every switch off nothing is looked up and the feed is empty.
// 2. Once per user, backfills the map from mail stored before avatars (senders and authenticated
//    From domains, newest first; recipients from the user's sent counts).
// 3. Refreshes the provider photo index of each mailbox when due (daily), with `accountPhotos`.
// 4. Resolves due entries, most recently seen first (so the last 90 days come first), in small
//    batches: fetches outside any transaction (4 at once per server, 1 per host), then one short
//    transaction writes the batch and its feed changes.
import {
  organizationScope,
  writeBatch,
  type Database,
  type ScopeOrganizationId,
  type Transaction,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { JobLogger } from '@cophrase/server';
import { asc, desc, eq, inArray, lt, lte, min, or, sql } from 'drizzle-orm';
import { ChangeBuffer } from '../change-buffer.ts';
import type { ComposeJobDeps } from '../compose.ts';
import {
  avatarAddresses,
  avatarMailboxState,
  avatarUsers,
  contactAddresses,
  mailboxes,
  type AvatarSwitch,
} from '../schema.ts';
import { ensureKeyedJobTx, noLiveJob, type SelfHealingJob } from '../sync/schedule.ts';
import { rowsOf } from '../threads.ts';
import { readUserSetting } from '../views.ts';
import { addressKey, domainKey, recordAvatarKeys, type AvatarKeySighting } from './ingest.ts';
import { serverAvatarLimiter } from './limiter.ts';
import { AVATARS_ACTOR, SWITCH_OF, applyVisibility, pushAvatarChange, switchesOf } from './map.ts';
import { refreshPhotoIndex } from './photos.ts';
import {
  PHOTO_MAILBOX_STATES,
  effectiveSwitches,
  resolveEntry,
  stagePhoto,
  writeResolution,
  type AvatarDeps,
  type AvatarOwner,
  type Resolution,
} from './resolve.ts';
import { AVATAR_REFRESH } from './schedule.ts';
import { AVATAR_JOB_KIND } from './source.ts';

export const AVATAR_JOB_LIMITS = {
  /** Entries resolved per batch (one write transaction). */
  batch: 20,
  /** Longest run; the successor continues at once. */
  runMs: 5 * 60_000,
  /** Successor at most this far ahead (switch changes are picked up then). */
  idleMs: 15 * 60_000,
  /** Backfill: most map entries a user gets from stored mail. */
  backfillKeys: 20_000,
  /** Most map entries a user keeps (the least recently seen go first). */
  entriesPerUser: 20_000,
  /** Entries not seen in mail for this long leave the map. */
  retireAfterMs: 90 * 24 * 3_600_000,
} as const;

/**
 * Removes the user's entries not seen in mail for 90 days and those beyond the per-user cap
 * (least recently seen first), with feed deletes for the visible ones. Their photo blobs are
 * collected once unreferenced. A key seen again later comes back as a new pending entry.
 */
export async function retireEntries(
  tx: Transaction,
  changes: ChangeBuffer,
  owner: AvatarOwner,
  now: Date,
  limits: { entriesPerUser: number; retireAfterMs: number } = AVATAR_JOB_LIMITS,
): Promise<number> {
  const scope = organizationScope(owner.organizationId);
  const cutoff = new Date(now.getTime() - limits.retireAfterMs);
  const overCap = tx
    .select({ id: avatarAddresses.id })
    .from(avatarAddresses)
    .where(scope.where(avatarAddresses, eq(avatarAddresses.userId, owner.userId)))
    .orderBy(desc(avatarAddresses.lastSeenAt), desc(avatarAddresses.id))
    .offset(limits.entriesPerUser);
  const gone = await tx
    .delete(avatarAddresses)
    .where(
      scope.where(
        avatarAddresses,
        eq(avatarAddresses.userId, owner.userId),
        or(lt(avatarAddresses.lastSeenAt, cutoff), inArray(avatarAddresses.id, overCap)),
      ),
    )
    .returning();
  for (const row of gone) {
    if (!row.visible) continue;
    pushAvatarChange(changes, { ...row, visible: false, revision: row.revision + 1 });
  }
  return gone.length;
}

export interface AvatarRunOptions {
  signal?: AbortSignal;
  log?: Pick<JobLogger, 'warn'>;
  notify?: (organizationId: Id<'org'>, seq: string) => void;
}

export interface AvatarRunResult {
  /** When the workspace's job should run next; null: no user has a mailbox here now. */
  nextRunAt: Date | null;
  resolved: number;
}

function organizationOf(value: unknown): Id<'org'> {
  const organizationId = (value as { organizationId?: unknown } | null)?.organizationId;
  if (typeof organizationId !== 'string' || !organizationId.startsWith('org_')) {
    throw new Error('avatars job without an organization id');
  }
  return organizationId as Id<'org'>;
}

/** Users with personal mailboxes in the workspace, and those mailboxes. */
async function workspaceUsers(db: Database, organizationId: ScopeOrganizationId) {
  const rows = await db
    .select()
    .from(mailboxes)
    .where(
      organizationScope(organizationId).where(
        mailboxes,
        eq(mailboxes.ownerType, 'user'),
        inArray(mailboxes.status, [...PHOTO_MAILBOX_STATES]),
      ),
    )
    .orderBy(asc(mailboxes.id));
  const byUser = new Map<Id<'usr'>, typeof rows>();
  for (const row of rows) {
    if (!row.ownerUserId) continue;
    byUser.set(row.ownerUserId, [...(byUser.get(row.ownerUserId) ?? []), row]);
  }
  return byUser;
}

/**
 * Records the user's switches; when they changed, makes the affected entries due: ones that never
 * asked a switch now on, and found ones whose switch is now off.
 */
async function noteSwitches(
  db: Database,
  owner: AvatarOwner,
  switches: readonly AvatarSwitch[],
): Promise<{ backfilled: boolean }> {
  return writeBatch(
    db,
    async (tx) => {
      const scope = organizationScope(owner.organizationId);
      const [state] = await tx
        .select()
        .from(avatarUsers)
        .where(scope.where(avatarUsers, eq(avatarUsers.userId, owner.userId)))
        .for('update');
      const before = state?.switches ?? [];
      const same = before.length === switches.length && before.every((s) => switches.includes(s));
      if (state && same) return { backfilled: state.backfilledAt !== null };
      const turnedOn = switches.filter((s) => !before.includes(s));
      const turnedOff = before.filter((s) => !switches.includes(s));
      if (state && (turnedOn.length > 0 || turnedOff.length > 0)) {
        const offSources = (Object.keys(SWITCH_OF) as (keyof typeof SWITCH_OF)[]).filter((source) =>
          turnedOff.includes(SWITCH_OF[source]),
        );
        // A switch turned on makes due only the keys it governs (logos: domains; the others:
        // addresses) that never asked it.
        const conditions = [
          ...turnedOn.map(
            (s) =>
              sql`(not (${avatarAddresses.checkedSwitches} @> array[${s}]::text[]) and position('@' in ${avatarAddresses.key}) ${s === 'brand' ? sql`=` : sql`>`} 0)`,
          ),
          ...(offSources.length > 0
            ? [
                sql`(${avatarAddresses.status} = 'found' and ${avatarAddresses.source} in (${sql.join(
                  offSources.map((source) => sql`${source}`),
                  sql`, `,
                )}))`,
              ]
            : []),
        ];
        await tx
          .update(avatarAddresses)
          .set({ nextCheckAt: sql`now()` })
          .where(
            scope.where(
              avatarAddresses,
              eq(avatarAddresses.userId, owner.userId),
              sql`(${sql.join(conditions, sql` or `)})`,
            ),
          );
      }
      await tx
        .insert(avatarUsers)
        .values(scope.values({ userId: owner.userId, switches: [...switches] }))
        .onConflictDoUpdate({
          target: [avatarUsers.organizationId, avatarUsers.userId],
          set: { switches: [...switches], updatedAt: sql`now()` },
        });
      return { backfilled: state?.backfilledAt != null };
    },
    { label: 'mail.avatars.switches' },
  );
}

/** One-time backfill of the user's map from stored mail (see the file comment). */
export async function backfillAvatarMap(
  db: Database,
  owner: AvatarOwner,
  limit: number = AVATAR_JOB_LIMITS.backfillKeys,
): Promise<number> {
  const own = sql`select b.id from mail.mailboxes b where b.organization_id = ${owner.organizationId}
    and b.owner_type = 'user' and b.owner_user_id = ${owner.userId}`;
  const notSpam = sql`not exists (select 1 from mail.message_labels ml
    join mail.labels l on l.id = ml.label_id
    where ml.message_id = m.id and l.system_id = 'spam' and ml.provider_state <> 'pending_remove')`;
  const senders = rowsOf<{ key: string; at: Date | string }>(
    await db.execute(sql`
      select lower(m.addresses -> 'from' ->> 'email') as key, max(m.internal_date) as at
      from mail.messages m
      where m.organization_id = ${owner.organizationId} and m.mailbox_id in (${own})
        and m.deleted_at is null and not m.draft and m.addresses -> 'from' ->> 'email' is not null
        and ${notSpam}
      group by 1 order by 2 desc limit ${limit}`),
  );
  const domains = rowsOf<{ key: string; at: Date | string; messageId: Id<'msg'> }>(
    await db.execute(sql`
      select lower(split_part(m.addresses -> 'from' ->> 'email', '@', 2)) as key,
        max(m.internal_date) as at,
        (array_agg(m.id order by m.internal_date desc))[1] as "messageId"
      from mail.messages m
      where m.organization_id = ${owner.organizationId} and m.mailbox_id in (${own})
        and m.deleted_at is null and not m.draft and m.from_authenticated is true
        and ${notSpam}
      group by 1 order by 2 desc limit ${limit}`),
  );
  const recipients = await db
    .select({ key: contactAddresses.address, at: contactAddresses.lastSentAt })
    .from(contactAddresses)
    .where(
      organizationScope(owner.organizationId).where(
        contactAddresses,
        eq(contactAddresses.userId, owner.userId),
        sql`${contactAddresses.sentCount} > 0`,
      ),
    )
    .orderBy(desc(contactAddresses.lastSentAt))
    .limit(limit);
  const sightings: AvatarKeySighting[] = [];
  for (const row of [...senders, ...recipients]) {
    const key = addressKey(row.key);
    if (key && row.at) sightings.push({ key, at: new Date(row.at) });
  }
  for (const row of domains) {
    const key = domainKey(`x@${row.key}`);
    if (key) sightings.push({ key, at: new Date(row.at), authMessageId: row.messageId });
  }
  let added = 0;
  for (let start = 0; start < sightings.length; start += 500) {
    added += await writeBatch(
      db,
      (tx) => recordAvatarKeys(tx, owner, sightings.slice(start, start + 500)),
      { label: 'mail.avatars.backfill' },
    );
  }
  await db
    .update(avatarUsers)
    .set({ backfilledAt: sql`now()`, updatedAt: sql`now()` })
    .where(
      organizationScope(owner.organizationId).where(
        avatarUsers,
        eq(avatarUsers.userId, owner.userId),
      ),
    );
  return added;
}

/** Pushes due entries nothing may look up now a day ahead (no switch for their kind is on). */
async function parkDue(
  db: Database,
  owner: AvatarOwner,
  switches: readonly AvatarSwitch[],
  now: Date,
): Promise<void> {
  const addresses = switches.some((s) => s !== 'brand');
  const domains = switches.includes('brand');
  if (addresses && domains) return;
  const kind =
    !addresses && !domains
      ? undefined
      : addresses
        ? sql`position('@' in ${avatarAddresses.key}) = 0`
        : sql`position('@' in ${avatarAddresses.key}) > 0`;
  await db
    .update(avatarAddresses)
    .set({ nextCheckAt: new Date(now.getTime() + AVATAR_REFRESH.indexMs) })
    .where(
      organizationScope(owner.organizationId).where(
        avatarAddresses,
        eq(avatarAddresses.userId, owner.userId),
        lte(avatarAddresses.nextCheckAt, now),
        kind,
      ),
    );
}

/** Resolves one batch of the user's due entries; returns how many (0: none due). */
async function resolveBatch(
  deps: AvatarDeps,
  owner: AvatarOwner,
  switches: readonly AvatarSwitch[],
  options: AvatarRunOptions,
): Promise<number> {
  options.signal?.throwIfAborted();
  const now = new Date(deps.now());
  const due = await deps.db
    .select()
    .from(avatarAddresses)
    .where(
      organizationScope(owner.organizationId).where(
        avatarAddresses,
        eq(avatarAddresses.userId, owner.userId),
        lte(avatarAddresses.nextCheckAt, now),
      ),
    )
    .orderBy(desc(avatarAddresses.lastSeenAt), asc(avatarAddresses.id))
    .limit(AVATAR_JOB_LIMITS.batch);
  if (due.length === 0) return 0;
  const outcomes = await Promise.all(
    due.map(async (row) => {
      const resolution: Resolution = await resolveEntry(deps, owner, row, switches).catch(
        () => ({ status: 'error', code: 'resolve_failed' }) as const,
      );
      const staged =
        resolution.status === 'found' && resolution.kind === 'person' && deps.blobs
          ? await stagePhoto(deps.blobs, owner, resolution.photo)
          : null;
      return { row, resolution, staged };
    }),
  );
  const seqs = await writeBatch(
    deps.db,
    async (tx) => {
      const changes = new ChangeBuffer(owner.organizationId, AVATARS_ACTOR);
      for (const { row, resolution, staged } of outcomes) {
        await writeResolution(tx, changes, deps, owner, row.id, resolution, {
          staged,
          switches,
        });
      }
      return changes.flush(tx);
    },
    { label: 'mail.avatars.resolve' },
  ).catch(async (error: unknown) => {
    for (const { staged } of outcomes)
      if (staged) await deps.blobs?.discard(staged).catch(() => {});
    throw error;
  });
  const last = seqs.at(-1);
  if (last) options.notify?.(owner.organizationId, last);
  return due.length;
}

/** One run for the workspace (see the file comment). */
export async function runAvatarJob(
  deps: AvatarDeps,
  organizationId: ScopeOrganizationId,
  options: AvatarRunOptions = {},
): Promise<AvatarRunResult> {
  const started = deps.now();
  const deadline = started + AVATAR_JOB_LIMITS.runMs;
  // Throttling answers apply to the rest of this run at once (`AvatarDeps.throttled`).
  const run: AvatarDeps = { ...deps, throttled: deps.throttled ?? new Map() };
  let resolved = 0;
  let more = false;
  let nextAt = started + AVATAR_JOB_LIMITS.idleMs;
  const users = await workspaceUsers(run.db, organizationId);
  // Nobody to resolve for: no successor (ingest or the scheduler starts the job again).
  if (users.size === 0) return { nextRunAt: null, resolved: 0 };
  const warn = (userId: Id<'usr'>, error: unknown) =>
    options.log?.warn(
      { organizationId, userId, error: error instanceof Error ? error.message : String(error) },
      'avatar run failed for a user',
    );
  /** Users with lookups to make, resolved round-robin below. */
  const active: { owner: AvatarOwner; switches: AvatarSwitch[] }[] = [];
  for (const [userId, boxes] of users) {
    options.signal?.throwIfAborted();
    let owner: AvatarOwner = { organizationId, userId };
    try {
      const { avatars } = await readUserSetting(run.db, owner, 'privacy');
      if (run.userUpstream) owner = { ...owner, upstream: avatars.upstream };
      const switches = effectiveSwitches(run, switchesOf(avatars));
      const { backfilled } = await noteSwitches(run.db, owner, switches);
      // The feed follows the switches at once, before any lookup; old entries retire.
      for (;;) {
        const flipped = await writeBatch(
          run.db,
          async (tx) => {
            const changes = new ChangeBuffer(organizationId, AVATARS_ACTOR);
            const count =
              (await applyVisibility(tx, changes, owner, switches)) +
              (await retireEntries(tx, changes, owner, new Date(run.now())));
            return { count, last: (await changes.flush(tx)).at(-1) };
          },
          { label: 'mail.avatars.visibility' },
        );
        if (flipped.last) options.notify?.(organizationId, flipped.last);
        if (flipped.count === 0) break;
      }
      if (switches.length === 0) {
        await parkDue(run.db, owner, switches, new Date(run.now()));
        continue;
      }
      if (!backfilled) await backfillAvatarMap(run.db, owner);
      if (switches.includes('account')) {
        for (const mailbox of boxes) {
          if (run.now() >= deadline) {
            more = true;
            break;
          }
          const refreshed = await refreshPhotoIndex(run, owner, mailbox, options.signal);
          nextAt = Math.min(nextAt, refreshed.nextAt.getTime());
        }
      }
      await parkDue(run.db, owner, switches, new Date(run.now()));
      active.push({ owner, switches });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      warn(userId, error);
    }
  }
  // Round-robin, a batch per user per turn, so one big map cannot starve the others.
  while (active.length > 0) {
    if (run.now() >= deadline) {
      more = true;
      break;
    }
    for (let i = 0; i < active.length;) {
      const { owner, switches } = active[i]!;
      let count = 0;
      try {
        count = await resolveBatch(run, owner, switches, options);
      } catch (error) {
        if (options.signal?.aborted) throw error;
        warn(owner.userId, error);
      }
      resolved += count;
      if (count === 0) active.splice(i, 1);
      else i += 1;
    }
  }
  const [next] = await run.db
    .select({ at: min(avatarAddresses.nextCheckAt) })
    .from(avatarAddresses)
    .where(organizationScope(organizationId).where(avatarAddresses));
  if (next?.at) nextAt = Math.min(nextAt, new Date(next.at).getTime());
  const [index] = await run.db
    .select({ at: min(avatarMailboxState.nextIndexAt) })
    .from(avatarMailboxState)
    .where(organizationScope(organizationId).where(avatarMailboxState));
  if (index?.at) nextAt = Math.min(nextAt, new Date(index.at).getTime());
  if (more) nextAt = deps.now();
  return { nextRunAt: new Date(Math.max(nextAt, deps.now() + 1_000)), resolved };
}

/** The workspace job as the sync engine registers it (with the compose jobs). */
export function createAvatarsJob(deps: ComposeJobDeps): SelfHealingJob {
  return {
    kind: AVATAR_JOB_KIND,
    definition: {
      maxAttempts: 20,
      async handle({ db, job, signal, log, notifyChanges }) {
        const organizationId = organizationOf(job.payload) as ScopeOrganizationId;
        const options = deps.moduleOptions();
        if (!options) return;
        const avatarDeps: AvatarDeps = {
          db,
          now: deps.now,
          adapters:
            options.avatars?.adapters ??
            ((database, mailbox) => deps.engine.adapterFor(database, mailbox)),
          blobs: options.blobs ?? null,
          lookup: options.avatars?.public ?? null,
          limiter: options.avatars?.limiter ?? serverAvatarLimiter,
          userUpstream: options.avatars?.userUpstream === true,
        };
        const result = await runAvatarJob(avatarDeps, organizationId, {
          signal,
          log,
          notify: notifyChanges,
        });
        const runAt = result.nextRunAt;
        if (!runAt) return;
        await db.transaction((tx) =>
          ensureKeyedJobTx(
            tx,
            AVATAR_JOB_KIND,
            { field: 'organizationId', value: organizationId },
            organizationId,
            { runAt, exceptJobId: job.id },
          ),
        );
      },
    },
    async orphaned(db) {
      const result = await db.execute(sql`
        select distinct m.organization_id as "organizationId" from mail.mailboxes m
        where m.owner_type = 'user' and m.status in (${sql.join(
          PHOTO_MAILBOX_STATES.map((status) => sql`${status}`),
          sql`, `,
        )})
          and ${noLiveJob(AVATAR_JOB_KIND, 'organizationId', sql`m.organization_id`)}`);
      return rowsOf<{ organizationId: Id<'org'> }>(result).map((row) => ({
        key: { field: 'organizationId' as const, value: row.organizationId },
        organizationId: row.organizationId,
      }));
    },
  };
}
