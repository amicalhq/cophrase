// SPDX-License-Identifier: AGPL-3.0-only

// notes-demo: an example module, the smallest one that uses every part of the module interface.
// Start here when writing a module: its own Postgres schema and migrations with a foreign key
// into core, commands that write changes, a synced entity with snapshots, a capability, a
// scheduled job, local-only data and a blob route. The server's tests and the desktop's
// end-to-end tests drive it; every desktop build loads it, with tags-demo, as an example. Its
// page is at `/notes` in the app; no navigation lists it.
import { organizationScope } from '@cophrase/db';
import {
  DEMO_COMMANDS,
  DEMO_NOTE_ENTITY,
  DemoNote,
  DemoNoteCreate,
  DemoNoteDelete,
  DemoNoteUpdate,
} from '@cophrase/contracts';
import type { Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { asc, count, eq, gt, isNull, sql } from 'drizzle-orm';
import { fileURLToPath } from 'node:url';
import { ServerError } from '../../errors.ts';
import { defineCommand, defineEntity, defineModule, type CommandContext } from '../../module.ts';
import { identiconPng } from './png.ts';
import { notes } from './schema.ts';

export const NOTES_DEMO_MODULE_ID = 'notes-demo';
export const COUNT_NOTES_JOB = 'notes-demo.count';

type NoteRow = typeof notes.$inferSelect;

export function toDemoNote(row: NoteRow): DemoNote {
  return {
    id: row.id,
    organizationId: row.organizationId,
    text: row.text,
    revision: row.revision,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function lockNote(tx: Transaction, ctx: CommandContext, id: Id<'dmn'>): Promise<NoteRow> {
  const [row] = await tx
    .select()
    .from(notes)
    .where(
      organizationScope(ctx.organizationId).where(notes, eq(notes.id, id), isNull(notes.deletedAt)),
    )
    .for('update');
  if (!row) throw new ServerError('not_found', 'Note not found', { id });
  if (ctx.expectedRevision !== undefined && ctx.expectedRevision !== row.revision) {
    throw new ServerError('revision_mismatch', 'The note was changed by someone else', {
      id,
      expectedRevision: ctx.expectedRevision,
      currentRevision: row.revision,
    });
  }
  return row;
}

function recordUpsert(ctx: CommandContext, note: DemoNote): void {
  ctx.recordChange({
    scopeType: 'organization',
    scopeId: ctx.organizationId,
    entity: DEMO_NOTE_ENTITY,
    entityId: note.id,
    op: 'upsert',
    revision: note.revision,
    data: note,
  });
}

const createNote = defineCommand({
  type: DEMO_COMMANDS.create,
  apiScope: 'settings',
  payload: DemoNoteCreate,
  async handle(ctx, payload, tx) {
    // Ids are never reused, including deleted (tombstoned) notes, so revisions only grow.
    // ON CONFLICT DO NOTHING also covers two creates of one id racing.
    const [row] = await tx
      .insert(notes)
      .values(
        organizationScope(ctx.organizationId).values({
          id: payload.id,
          text: payload.text,
          revision: 1,
          createdByCommand: ctx.commandId,
        }),
      )
      .onConflictDoNothing({ target: notes.id })
      .returning();
    if (!row) throw new ServerError('conflict', 'A note with this id exists', { id: payload.id });
    const note = toDemoNote(row);
    recordUpsert(ctx, note);
    return note;
  },
});

const updateNote = defineCommand({
  type: DEMO_COMMANDS.update,
  apiScope: 'settings',
  payload: DemoNoteUpdate,
  supportsExpectedRevision: true,
  async handle(ctx, payload, tx) {
    const current = await lockNote(tx, ctx, payload.id);
    const [row] = await tx
      .update(notes)
      .set({ text: payload.text, revision: current.revision + 1, updatedAt: sql`now()` })
      .where(organizationScope(ctx).where(notes, eq(notes.id, payload.id)))
      .returning();
    const note = toDemoNote(row!);
    recordUpsert(ctx, note);
    return note;
  },
});

const deleteNote = defineCommand({
  type: DEMO_COMMANDS.delete,
  apiScope: 'settings',
  payload: DemoNoteDelete,
  supportsExpectedRevision: true,
  async handle(ctx, payload, tx) {
    const current = await lockNote(tx, ctx, payload.id);
    const revision = current.revision + 1;
    await tx
      .update(notes)
      .set({ revision, deletedAt: sql`now()`, updatedAt: sql`now()` })
      .where(organizationScope(ctx).where(notes, eq(notes.id, payload.id)));
    ctx.recordChange({
      scopeType: 'organization',
      scopeId: ctx.organizationId,
      entity: DEMO_NOTE_ENTITY,
      entityId: payload.id,
      op: 'delete',
      revision,
    });
    return { id: payload.id, revision };
  },
});

const noteEntity = defineEntity({
  name: DEMO_NOTE_ENTITY,
  schema: DemoNote,
  async read(ctx, scope, cursor, limit, tx) {
    if (scope.type !== 'organization' || scope.id !== ctx.organizationId) {
      return { rows: [], hasMore: false };
    }
    const rows = await tx
      .select()
      .from(notes)
      .where(
        organizationScope(ctx.organizationId).where(
          notes,
          isNull(notes.deletedAt),
          cursor ? gt(notes.id, cursor as Id<'dmn'>) : undefined,
        ),
      )
      .orderBy(asc(notes.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    return {
      rows: page.map((row) => ({
        entityId: row.id,
        revision: row.revision,
        data: toDemoNote(row),
      })),
      ...(hasMore ? { cursor: page.at(-1)!.id } : {}),
      hasMore,
    };
  },
});

const BLOB_ID = /^[A-Za-z0-9_-]{1,128}$/;

export const notesDemoModule = defineModule({
  id: NOTES_DEMO_MODULE_ID,
  capabilities: { demoNotes: { version: 1 } },
  migrations: {
    schema: 'notes_demo',
    folder: fileURLToPath(new URL('./migrations', import.meta.url)),
  },
  // Notes exist only on this device in the desktop app.
  localData: { tables: [notes] },
  commands: [createNote, updateNote, deleteNote],
  entities: [noteEntity],
  jobs: {
    [COUNT_NOTES_JOB]: {
      schedule: { everyMs: 86_400_000 },
      async handle({ db, log }) {
        const totals = await db
          .select({ organizationId: notes.organizationId, notes: count() })
          .from(notes)
          .where(isNull(notes.deletedAt))
          .groupBy(notes.organizationId);
        log.info({ organizations: totals.length, totals }, 'counted example notes');
      },
    },
  },
  routes(api) {
    api.blob('/v1/demo/blobs/:id', async (_ctx, request) => {
      const { id } = request.params as { id: string };
      if (!BLOB_ID.test(id)) return null;
      const png = identiconPng(id);
      return Promise.resolve({
        contentType: 'image/png',
        body: png,
        length: png.length,
        cacheControl: 'private, max-age=31536000, immutable',
      });
    });
  },
});

export default notesDemoModule;
