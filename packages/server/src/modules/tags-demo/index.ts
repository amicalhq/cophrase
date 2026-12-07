// SPDX-License-Identifier: AGPL-3.0-only

// tags-demo: a second example module, whose schema references notes-demo's. It shows a module
// that requires another: a foreign key across module schemas, and migrations that run after
// the required module's.
import { organizationScope } from '@cophrase/db';
import { idSchema } from '@cophrase/ids';
import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { ServerError } from '../../errors.ts';
import { defineCommand, defineEntity, defineModule, type CommandContext } from '../../module.ts';
import { notes } from '../notes-demo/schema.ts';
import { tags } from './schema.ts';

export const TAGS_DEMO_MODULE_ID = 'tags-demo';
export const DEMO_TAG_ENTITY = 'demo_tag';
export const DEMO_TAG_COMMANDS = { add: 'demo_tag.add', remove: 'demo_tag.remove' } as const;

export const DemoTagInput = z.object({
  noteId: idSchema('dmn'),
  tag: z.string().trim().min(1).max(64),
});

export const DemoTag = z.object({
  noteId: idSchema('dmn'),
  tag: z.string(),
  organizationId: idSchema('org'),
  revision: z.number().int().positive(),
});
export type DemoTag = z.infer<typeof DemoTag>;

type TagRow = typeof tags.$inferSelect;

const tagKey = sql`(${tags.noteId} || ':' || ${tags.tag}) collate "C"`;
const tagEntityId = (row: Pick<TagRow, 'noteId' | 'tag'>) => `${row.noteId}:${row.tag}`;

function toDemoTag(row: TagRow): DemoTag {
  return {
    noteId: row.noteId,
    tag: row.tag,
    organizationId: row.organizationId,
    revision: row.revision,
  };
}

function record(ctx: CommandContext, row: TagRow, op: 'upsert' | 'delete'): void {
  ctx.recordChange({
    scopeType: 'organization',
    scopeId: ctx.organizationId,
    entity: DEMO_TAG_ENTITY,
    entityId: tagEntityId(row),
    op,
    revision: row.revision,
    ...(op === 'upsert' ? { data: toDemoTag(row) } : {}),
  });
}

const addTag = defineCommand({
  type: DEMO_TAG_COMMANDS.add,
  apiScope: 'settings',
  payload: DemoTagInput,
  async handle(ctx, payload, tx) {
    const [note] = await tx
      .select({ id: notes.id })
      .from(notes)
      .where(
        organizationScope(ctx.organizationId).where(
          notes,
          eq(notes.id, payload.noteId),
          isNull(notes.deletedAt),
        ),
      );
    if (!note) throw new ServerError('not_found', 'Note not found', { noteId: payload.noteId });
    // A removed tag is a tombstone; adding it again continues its revision.
    const [row] = await tx
      .insert(tags)
      .values(organizationScope(ctx.organizationId).values({ ...payload, revision: 1 }))
      .onConflictDoUpdate({
        target: [tags.noteId, tags.tag],
        set: { revision: sql`${tags.revision} + 1`, deletedAt: null },
        setWhere: sql`${tags.deletedAt} is not null`,
      })
      .returning();
    if (!row) {
      const [current] = await tx
        .select()
        .from(tags)
        .where(
          organizationScope(ctx).where(
            tags,
            and(eq(tags.noteId, payload.noteId), eq(tags.tag, payload.tag)),
          ),
        );
      return toDemoTag(current!);
    }
    record(ctx, row, 'upsert');
    return toDemoTag(row);
  },
});

const removeTag = defineCommand({
  type: DEMO_TAG_COMMANDS.remove,
  apiScope: 'settings',
  payload: DemoTagInput,
  async handle(ctx, payload, tx) {
    const [row] = await tx
      .update(tags)
      .set({ revision: sql`${tags.revision} + 1`, deletedAt: sql`now()` })
      .where(
        organizationScope(ctx.organizationId).where(
          tags,
          eq(tags.noteId, payload.noteId),
          eq(tags.tag, payload.tag),
          isNull(tags.deletedAt),
        ),
      )
      .returning();
    if (!row) throw new ServerError('not_found', 'Tag not found', { ...payload });
    record(ctx, row, 'delete');
    return { noteId: row.noteId, tag: row.tag, revision: row.revision };
  },
});

const tagEntity = defineEntity({
  name: DEMO_TAG_ENTITY,
  schema: DemoTag,
  async read(ctx, scope, cursor, limit, tx) {
    if (scope.type !== 'organization' || scope.id !== ctx.organizationId) {
      return { rows: [], hasMore: false };
    }
    // Tags of deleted notes are not current rows. (A note's deletion change tells clients to
    // drop the note; they drop its tags with it.)
    const joined = await tx
      .select({ tag: tags })
      .from(tags)
      .innerJoin(
        notes,
        organizationScope(ctx.organizationId).where(notes, eq(notes.id, tags.noteId)),
      )
      .where(
        organizationScope(ctx.organizationId).where(
          tags,
          isNull(tags.deletedAt),
          isNull(notes.deletedAt),
          cursor ? gt(tagKey, cursor) : undefined,
        ),
      )
      .orderBy(asc(tagKey))
      .limit(limit + 1);
    const rows = joined.map((row) => row.tag);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    return {
      rows: page.map((row) => ({
        entityId: tagEntityId(row),
        revision: row.revision,
        data: toDemoTag(row),
      })),
      ...(hasMore ? { cursor: tagEntityId(page.at(-1)!) } : {}),
      hasMore,
    };
  },
});

export const tagsDemoModule = defineModule({
  id: TAGS_DEMO_MODULE_ID,
  capabilities: { demoTags: { version: 1 } },
  requires: { modules: ['notes-demo'] },
  migrations: {
    schema: 'tags_demo',
    folder: fileURLToPath(new URL('./migrations', import.meta.url)),
  },
  // Notes exist only on this device in the desktop app.
  localData: { tables: [tags] },
  commands: [addTag, removeTag],
  entities: [tagEntity],
});

export default tagsDemoModule;
