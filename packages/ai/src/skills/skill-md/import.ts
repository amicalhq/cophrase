// SPDX-License-Identifier: AGPL-3.0-only

// `ai.skill.import`: a `SKILL.md` file becomes a disabled, unconfirmed custom skill
// (`origin 'imported'`, `source_hash`, no approvals). Also what the confirmation screen shows
// (`skillConfirmation`) and the dry run behind the import preview (`previewSkillFile`).
//
// The file is checked twice over: its fields are mapped onto a whole `SkillConfig` and parsed by
// the same contract a skill written in the editor passes (`CreateSkillPayload`), then by
// `checkConfig` (registered tools, `json` only with the file's own schema, tools need text
// output). Tool keys the server does not register are dropped with a note. A slug clash gets a
// numeric suffix.
import { organizationScope } from '@cophrase/db';
import {
  AI_COMMANDS,
  BUILT_IN_SKILLS,
  CreateSkillPayload,
  ImportSkillPayload,
  type ContextSpec,
  type ImportSkillResult,
  type SkillConfig,
  type SkillConfirmation,
  type SkillImportPreview,
} from '@cophrase/contracts';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { defineCommand, ServerError } from '@cophrase/server';
import { and, isNotNull } from 'drizzle-orm';
import type { z } from 'zod';
import type { AiDeps } from '../../contribution.ts';
import { toolRegistry } from '../../policy/agent.ts';
import { aiSkills } from '../../schema.ts';
import { checkConfig, checkSkillRoom, ownerOf } from '../custom.ts';
import { skillUpsert } from '../overrides.ts';
import { parseSkillFile, shown, slugFromName } from './format.ts';

interface UserRef {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
}

/** What a file with no `cophrase` block (or with gaps) gets: nothing read, nothing sent. */
const DEFAULT_CONFIG = {
  context: [] as ContextSpec[],
  tools: 'none' as const,
  output: 'text' as const,
  surfaces: ['palette', 'chat'] as SkillConfig['surfaces'],
  tier: 'fast' as const,
};

export interface MappedSkill {
  name: string;
  description: string;
  prompt: string;
  /** The slug before the clash check. */
  slug: string;
  config: SkillConfig;
  hash: string;
  notes: string[];
}

function issuesOf(error: z.ZodError): string[] {
  return error.issues
    .slice(0, 8)
    .map((issue) => `${issue.path.join('.') || 'file'}: ${issue.message}`);
}

/** A file as a skill ready to insert: parsed, mapped, tools filtered, config checked. */
export function mapSkillFile(deps: AiDeps, file: string): MappedSkill {
  const parsed = parseSkillFile(file);
  const notes = [...parsed.notes];
  const registry = toolRegistry(deps);

  const config: Record<string, unknown> = { ...DEFAULT_CONFIG, ...parsed.config };
  if (!parsed.hasBlock) {
    notes.push('The file has no cophrase block; it reads no mail and uses no tools.');
  }
  const tools = config['tools'];
  if (tools !== 'none') {
    if (!Array.isArray(tools) || tools.some((t) => typeof t !== 'string')) {
      throw new ServerError('bad_request', 'tools is a list of tool keys or none', {
        code: 'skill_file_invalid',
        issues: ['cophrase.tools: expected a list of tool keys or “none”'],
      });
    }
    const kept: string[] = [];
    for (const key of new Set(tools as string[])) {
      if (registry.has(key)) kept.push(key);
      else notes.push(`Dropped the tool “${shown(key)}”: it does not exist here.`);
    }
    config['tools'] = kept.length > 0 ? kept : 'none';
  }
  // Never read from a file.
  config['toolApprovals'] = {};
  config['memories'] = false;

  const name = typeof parsed.name === 'string' ? parsed.name.trim() : parsed.name;
  const asked = typeof parsed.slug === 'string' && parsed.slug.length > 0 ? parsed.slug : null;
  const slug = slugFromName(asked ?? (typeof name === 'string' ? name : ''));
  const checked = CreateSkillPayload.safeParse({
    id: newId('skl'),
    // Only the shape is checked here; the real slug is picked against the user's own.
    slug: 'imported',
    name,
    description: parsed.description,
    prompt: parsed.prompt,
    config,
    enabled: false,
  });
  if (!checked.success) {
    throw new ServerError('bad_request', 'This is not a valid skill file', {
      code: 'skill_file_invalid',
      issues: issuesOf(checked.error),
    });
  }
  const value = checked.data;
  if (asked !== null && asked !== slug) notes.push(`The command name was adjusted to /${slug}.`);
  checkConfig(deps, value.config, [value.config.outputSchema]);
  return {
    name: value.name,
    description: value.description,
    prompt: value.prompt,
    slug,
    config: value.config,
    hash: parsed.hash,
    notes,
  };
}

const CONTEXT_LABELS: Record<ContextSpec['kind'], (spec: ContextSpec) => string> = {
  message: () => 'The open message',
  thread: () => 'The open conversation',
  messageSet: (spec) =>
    'query' in spec ? `Mail matching “${spec.query}”` : 'Mail since the automation last ran',
  calendarToday: () => 'Today’s calendar',
  availability: (spec) => `Your availability for ${'days' in spec ? spec.days : '?'} day(s)`,
  selection: () => 'The text you select',
  search: (spec) => `Mail search results for “${'query' in spec ? spec.query : ''}”`,
  event: () => 'The calendar event that triggers it',
  eventThreads: (spec) =>
    `Recent conversations with the event’s attendees (${'days' in spec ? spec.days : '?'} days)`,
};

/** What each context source reads, in words for the confirmation screen. */
export function contextLabels(context: readonly ContextSpec[]): string[] {
  return context.map((spec) => CONTEXT_LABELS[spec.kind](spec));
}

/**
 * What the confirmation screen shows for a skill's config: each tool with its effect, the context
 * it reads, its output (and schema), and the surfaces it appears on. A tool no longer registered
 * is listed with effect `external`, the cautious reading.
 */
export function skillConfirmation(deps: AiDeps, config: SkillConfig): SkillConfirmation {
  const registry = toolRegistry(deps);
  const keys = config.tools === 'none' ? [] : config.tools;
  return {
    tools: keys.map((key) => ({ key, effect: registry.get(key)?.effect ?? 'external' })),
    context: config.context,
    output: config.output,
    outputSchema: config.outputSchema ?? null,
    surfaces: config.surfaces,
  };
}

/** The first free slug: `base`, then `base_2`, `base_3`, … (within 32 characters). */
export async function freeSlug(db: Executor, ctx: UserRef, base: string): Promise<string> {
  const used = new Set(
    (
      await db
        .select({ slug: aiSkills.slug })
        .from(aiSkills)
        .where(organizationScope(ctx).where(aiSkills, and(ownerOf(ctx), isNotNull(aiSkills.slug))))
    ).map((r) => r.slug),
  );
  const taken = (slug: string) =>
    used.has(slug) || (BUILT_IN_SKILLS as readonly string[]).includes(slug);
  if (!taken(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const suffix = `_${n}`;
    const candidate = `${base.slice(0, 32 - suffix.length)}${suffix}`;
    if (!taken(candidate)) return candidate;
  }
  throw new ServerError('conflict', 'No free command name', { code: 'slug_taken' });
}

/** The import without saving anything: what the screen would show. */
export async function previewSkillFile(
  deps: AiDeps,
  db: Executor,
  ctx: UserRef,
  file: string,
): Promise<SkillImportPreview> {
  const mapped = mapSkillFile(deps, file);
  const slug = await freeSlug(db, ctx, mapped.slug);
  const notes = [...mapped.notes];
  if (slug !== mapped.slug)
    notes.push(`You already use /${mapped.slug}; this one becomes /${slug}.`);
  return {
    name: mapped.name,
    description: mapped.description,
    prompt: mapped.prompt,
    slug,
    notes,
    confirmation: skillConfirmation(deps, mapped.config),
    contextLabels: contextLabels(mapped.config.context),
  };
}

export function importSkillCommand(deps: AiDeps) {
  return defineCommand({
    type: AI_COMMANDS.importSkill,
    apiScope: 'person',
    payload: ImportSkillPayload,
    async handle(ctx, payload, tx): Promise<ImportSkillResult> {
      const mapped = mapSkillFile(deps, payload.file);
      await checkSkillRoom(tx, ctx, payload.id);
      const slug = await freeSlug(tx, ctx, mapped.slug);
      const notes = [...mapped.notes];
      if (slug !== mapped.slug) {
        notes.push(`You already use /${mapped.slug}; this one became /${slug}.`);
      }
      const at = new Date(deps.now());
      const [row] = await tx
        .insert(aiSkills)
        .values(
          organizationScope(ctx.organizationId).values({
            id: payload.id,
            ownerType: 'user',
            ownerId: ctx.userId,
            key: null,
            slug,
            origin: 'imported',
            name: mapped.name,
            description: mapped.description,
            prompt: mapped.prompt,
            config: mapped.config,
            enabled: false,
            revision: 1,
            confirmedRevision: null,
            sourceHash: mapped.hash,
            createdAt: at,
            updatedAt: at,
          }),
        )
        .returning();
      ctx.recordChange(skillUpsert(row!));
      return {
        id: row!.id,
        slug,
        revision: row!.revision,
        notes,
        confirmation: skillConfirmation(deps, mapped.config),
      };
    },
  });
}
