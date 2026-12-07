// SPDX-License-Identifier: AGPL-3.0-only

// Skills on the client: the synced `ai_skill` collection (built-in overrides and the user's own
// skills), the editor's form model and its checks, the import preview and confirmation reads,
// export, the tool list, slash commands for custom skills, and the words for skill refusals.
import {
  AI_ENTITIES,
  AiSkill,
  BUILT_IN_SKILLS,
  BuiltInSkillView,
  CreateSkillPayload,
  SKILL_EXPORT_CONTENT_TYPE,
  SkillConfirmationView,
  SkillImportPreview,
  ToolList,
  UpdateSkillPayload,
  type BuiltInSkillKey,
  type ContextSpec,
  type ModelTier,
  type OutputSchemaNode,
  type SetSkillOverridePayload,
  type SkillConfig,
  type SkillOutput,
  type SkillSurface,
  type ToolEffect,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { ApiClient } from '../api.ts';
import { ApiClientError } from '../errors.ts';
import { userScopes } from '../mail/collections.ts';
import { createSyncedCollection, type SyncedCollection } from '../sync/synced-collection.ts';
import type { SlashCommand } from './describe.ts';

/** The caller's skill rows: overrides of built-ins (`key` set) and custom skills (`slug` set). */
export function createAiSkillCollection(
  api: ApiClient,
  id = 'ai-skill',
): SyncedCollection<AiSkill, Id<'skl'>> {
  return createSyncedCollection<AiSkill, Id<'skl'>>({
    id,
    api,
    entity: AI_ENTITIES.aiSkill,
    scopes: async () => userScopes(await api.session.get()),
    parse: (data) => AiSkill.parse(data),
    getKey: (row) => row.id,
  });
}

/** Names and one-line descriptions of the built-in skills (the server's registry). */
export const BUILT_IN_SKILL_INFO: Record<BuiltInSkillKey, { name: string; description: string }> = {
  summarize: {
    name: 'Summarize',
    description: 'Summarize an email thread: what it is about, decisions, open questions, asks.',
  },
  draft_reply: {
    name: 'Draft reply',
    description: 'Write a reply to the latest message of a thread, as a draft you review.',
  },
  rewrite: {
    name: 'Rewrite',
    description: 'Rewrite selected text in the composer: shorter, clearer, friendlier or fixed.',
  },
  ask: { name: 'Ask AI', description: 'Answer questions about your mail and calendar.' },
  brief: { name: 'Daily brief', description: 'Mail since the last brief and today’s calendar.' },
  extract_actions: {
    name: 'Extract action items',
    description: 'The action items in a thread: what has to be done, by whom and by when.',
  },
  meeting_prep: {
    name: 'Meeting prep',
    description: 'Prepare for a meeting from the event and recent mail with its attendees.',
  },
};

export const BUILT_IN_SKILL_KEYS: readonly BuiltInSkillKey[] = BUILT_IN_SKILLS;

/** Whether a custom skill row is one of the user's own skills (not a built-in override). */
export function isCustomSkill(skill: Pick<AiSkill, 'slug' | 'key'>): boolean {
  return skill.slug !== null && skill.key === null;
}

/** A skill can run only with a thread when it loads the thread or a message. */
export function skillNeedsThread(config: Pick<SkillConfig, 'context'>): boolean {
  return config.context.some((spec) => spec.kind === 'thread' || spec.kind === 'message');
}

/**
 * The user's custom skills that run from `surface` outside the dock (each listing it, enabled,
 * confirmed): on the thread menu any of them; in the composer only text skills that read the
 * selection (their answer replaces it); in the palette those that read no selection (the palette
 * runs them on the open thread).
 */
export function surfaceSkills(
  skills: readonly AiSkill[],
  surface: 'thread' | 'composer' | 'palette',
): AiSkill[] {
  return skills
    .filter((skill) => {
      const config = skill.config;
      if (!isCustomSkill(skill) || !skill.enabled || !skill.confirmed) return false;
      if (!(config.surfaces ?? []).includes(surface)) return false;
      const readsSelection = (config.context ?? []).some((spec) => spec.kind === 'selection');
      if (surface === 'composer') return config.output === 'text' && readsSelection;
      if (surface === 'palette') return !readsSelection;
      return true;
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The user's custom skills that can run in chat, as slash commands (`/<slug>`). */
export function customSlashCommands(skills: readonly AiSkill[]): SlashCommand[] {
  return skills
    .filter(
      (skill) =>
        isCustomSkill(skill) &&
        skill.enabled &&
        skill.confirmed &&
        (skill.config.surfaces ?? []).includes('chat'),
    )
    .map((skill) => ({
      command: `/${skill.slug!}`,
      skillKey: skill.slug!,
      description: skill.description.trim() || skill.name,
      needsThread: skillNeedsThread({ context: skill.config.context ?? [] }),
      custom: true,
    }))
    .sort((a, b) => a.command.localeCompare(b.command));
}

// ---- The editor's form ---------------------------------------------------------------------

export const SURFACE_LABELS: Record<SkillSurface, string> = {
  thread: 'Thread',
  composer: 'Composer',
  palette: 'Command palette',
  chat: 'Chat (slash command)',
  automation: 'Automations',
};

export const TIER_LABELS: Record<ModelTier, string> = {
  classify: 'Classify',
  fast: 'Fast',
  standard: 'Standard',
  strong: 'Strong',
};

export const OUTPUT_LABELS: Record<SkillOutput, string> = {
  text: 'Text',
  draft: 'A draft reply',
  actions: 'Actions on the thread',
  json: 'Structured data (JSON)',
  labels: 'Labels',
};

/** Context kinds the editor offers, in order. */
export const CONTEXT_KINDS = [
  'thread',
  'message',
  'selection',
  'search',
  'messageSet',
  'messageSetSinceLastRun',
  'calendarToday',
  'availability',
  'event',
  'eventThreads',
] as const;
export type ContextKind = (typeof CONTEXT_KINDS)[number];

export const CONTEXT_KIND_LABELS: Record<ContextKind, string> = {
  thread: 'The open thread',
  message: 'The latest message',
  selection: 'The selected text (or the chat message)',
  search: 'Mail matching a search',
  messageSet: 'A set of messages (a search)',
  messageSetSinceLastRun: 'Mail since the automation last ran',
  calendarToday: 'Today’s calendar',
  availability: 'Availability',
  event: 'The meeting it runs for',
  eventThreads: 'Recent threads with the meeting’s attendees',
};

/** The kind the editor shows for a context source. */
export function contextKindOf(spec: ContextSpec): ContextKind {
  if (spec.kind === 'messageSet' && 'sinceLastRun' in spec) return 'messageSetSinceLastRun';
  return spec.kind;
}

/** A new context source of a kind, with its defaults. */
export function defaultContext(kind: ContextKind): ContextSpec {
  switch (kind) {
    case 'search':
      return { kind: 'search', query: 'in:inbox' };
    case 'messageSet':
      return { kind: 'messageSet', query: 'in:inbox' };
    case 'messageSetSinceLastRun':
      return { kind: 'messageSet', sinceLastRun: true };
    case 'availability':
      return { kind: 'availability', days: 7 };
    case 'eventThreads':
      return { kind: 'eventThreads', days: 30, limit: 5 };
    default:
      return { kind };
  }
}

/** One line for a context source ("Mail matching “invoice”"). */
export function contextLabel(spec: ContextSpec): string {
  switch (spec.kind) {
    case 'search':
      return `Mail matching “${spec.query}”`;
    case 'messageSet':
      return 'query' in spec
        ? `Messages matching “${spec.query}”`
        : CONTEXT_KIND_LABELS.messageSetSinceLastRun;
    case 'availability':
      return `Availability for ${spec.days} ${spec.days === 1 ? 'day' : 'days'}`;
    case 'eventThreads':
      return `Up to ${spec.limit} threads from the last ${spec.days} days with the attendees`;
    default:
      return CONTEXT_KIND_LABELS[spec.kind];
  }
}

export interface SkillForm {
  slug: string;
  name: string;
  description: string;
  prompt: string;
  context: ContextSpec[];
  /** Tool keys the skill may call; empty means none. */
  tools: string[];
  output: SkillOutput;
  /** Kept unchanged from a duplicated built-in or an imported file (no schema editor). */
  outputSchema: OutputSchemaNode | undefined;
  surfaces: SkillSurface[];
  tier: ModelTier;
  memories: boolean;
  /** Tools the skill may call without asking ("always allow"; never a send tool). */
  alwaysAllow: string[];
  enabled: boolean;
}

export function emptySkillForm(): SkillForm {
  return {
    slug: '',
    name: '',
    description: '',
    prompt: '',
    context: [{ kind: 'thread' }],
    tools: [],
    output: 'text',
    outputSchema: undefined,
    surfaces: ['thread', 'chat'],
    tier: 'standard',
    memories: false,
    alwaysAllow: [],
    enabled: true,
  };
}

/** The form a custom skill row opens with. */
export function skillFormOf(skill: AiSkill): SkillForm {
  const config = skill.config;
  const tools = config.tools === undefined || config.tools === 'none' ? [] : [...config.tools];
  return {
    slug: skill.slug ?? '',
    name: skill.name,
    description: skill.description,
    prompt: skill.prompt ?? '',
    context: [...(config.context ?? [])],
    tools,
    output: config.output ?? 'text',
    outputSchema: config.outputSchema,
    surfaces: [...(config.surfaces ?? [])],
    tier: config.tier ?? 'standard',
    memories: config.memories ?? false,
    alwaysAllow: Object.keys(config.toolApprovals ?? {}),
    enabled: skill.enabled,
  };
}

/** The form a built-in opens with in the editor (read-only except its override fields). */
export function builtInFormOf(view: BuiltInSkillView): SkillForm {
  return skillFormOf({
    id: 'skl_builtin',
    key: view.key,
    slug: view.key,
    origin: 'override',
    basedOn: null,
    name: view.name,
    description: view.description,
    prompt: view.prompt,
    config: view.config,
    enabled: view.enabled,
    confirmed: true,
    revision: 0,
  });
}

/**
 * The `ai.skill.set_override` a built-in's editor form stands for: only the override fields it
 * changed (on/off, model tier, "always allow" for its own tools), or null when nothing changed, so
 * saving an unchanged built-in writes nothing.
 */
export function builtInOverrideOf(
  view: BuiltInSkillView,
  form: SkillForm,
): SetSkillOverridePayload | null {
  const tools = view.config.tools === 'none' ? [] : view.config.tools;
  const before = Object.keys(view.config.toolApprovals).sort();
  const after = form.alwaysAllow.filter((key) => tools.includes(key)).sort();
  const patch: SetSkillOverridePayload = { skillKey: view.key };
  if (form.enabled !== view.enabled) patch.enabled = form.enabled;
  if (form.tier !== view.config.tier) patch.tier = form.tier;
  if (before.join(',') !== after.join(','))
    patch.toolApprovals = Object.fromEntries(after.map((key) => [key, 'always' as const]));
  return Object.keys(patch).length > 1 ? patch : null;
}

/** `GET /v1/ai/skills/builtin/:key`: a built-in as it runs for the caller. */
export function getBuiltInSkill(api: ApiClient, key: BuiltInSkillKey): Promise<BuiltInSkillView> {
  return api.request(BuiltInSkillView, 'GET', `/v1/ai/skills/builtin/${key}`);
}

/** The whole config a form stands for (approvals only for tools the skill keeps). */
export function skillConfigOf(form: SkillForm): SkillConfig {
  const tools = form.tools.length === 0 ? ('none' as const) : form.tools;
  const approvals: Record<string, 'always'> = {};
  for (const key of form.alwaysAllow) if (form.tools.includes(key)) approvals[key] = 'always';
  return {
    context: form.context,
    tools,
    output: form.output,
    ...(form.output === 'json' && form.outputSchema ? { outputSchema: form.outputSchema } : {}),
    surfaces: form.surfaces,
    tier: form.tier,
    toolApprovals: approvals,
    memories: form.memories,
  };
}

export type SkillFormCheck<T> = { ok: true; payload: T } | { ok: false; error: string };

function firstIssue(issues: readonly { path: PropertyKey[]; message: string }[]): string {
  const issue = issues[0];
  if (!issue) return 'Check the fields.';
  const field = String(issue.path[0] ?? '');
  if (issue.message.includes('Hidden or control characters'))
    return `The ${field || 'text'} has hidden or control characters. Remove them and try again.`;
  if (field === 'slug')
    return issue.message.includes('built-in')
      ? 'That command is a built-in skill. Choose another.'
      : 'The command uses 2 to 32 lowercase letters, numbers or _, starting with a letter.';
  if (field === 'name') return 'Give the skill a name (up to 120 characters).';
  if (field === 'prompt') return 'Write the instructions (up to 8,000 characters).';
  if (field === 'description') return 'The description is up to 500 characters.';
  if (field === 'config') {
    const inner = String(issue.path[1] ?? '');
    if (inner === 'surfaces') return 'Choose where the skill can run.';
    if (inner === 'context') return 'Check what the skill reads.';
    return 'Check the skill’s settings.';
  }
  return issue.message;
}

/** Checks the form the way the server will (and a little more): the create payload or why not. */
export function checkSkillForm(form: SkillForm, id: Id<'skl'>): SkillFormCheck<CreateSkillPayload> {
  if (form.surfaces.length === 0) return { ok: false, error: 'Choose where the skill can run.' };
  if (form.tools.length > 0 && form.output !== 'text')
    return { ok: false, error: 'A skill that uses tools answers with text.' };
  const parsed = CreateSkillPayload.safeParse({
    id,
    slug: form.slug.trim(),
    name: form.name,
    description: form.description,
    prompt: form.prompt,
    config: skillConfigOf(form),
    enabled: form.enabled,
  });
  if (!parsed.success) return { ok: false, error: firstIssue(parsed.error.issues) };
  return { ok: true, payload: parsed.data };
}

/** The update for an existing custom skill: only the fields that changed (null: nothing did). */
export function skillUpdateOf(
  skill: AiSkill,
  form: SkillForm,
): SkillFormCheck<UpdateSkillPayload | null> {
  const check = checkSkillForm(form, skill.id);
  if (!check.ok) return check;
  const next = check.payload;
  const before = skillFormOf(skill);
  const patch: Record<string, unknown> = {};
  if (next.slug !== skill.slug) patch.slug = next.slug;
  if (next.name !== skill.name) patch.name = next.name;
  if (next.description !== skill.description) patch.description = next.description;
  if (next.prompt !== skill.prompt) patch.prompt = next.prompt;
  if (next.enabled !== skill.enabled) patch.enabled = next.enabled;
  if (JSON.stringify(next.config) !== JSON.stringify(skillConfigOf(before)))
    patch.config = next.config;
  if (Object.keys(patch).length === 0) return { ok: true, payload: null };
  const parsed = UpdateSkillPayload.safeParse({
    id: skill.id,
    expectedRevision: skill.revision,
    ...patch,
  });
  if (!parsed.success) return { ok: false, error: firstIssue(parsed.error.issues) };
  return { ok: true, payload: parsed.data };
}

/**
 * Whether saving changes what an imported skill's confirmation covers (tools, context, output,
 * its schema or surfaces): the skill then needs confirming again before it runs.
 */
export function needsReconfirmation(skill: AiSkill, form: SkillForm): boolean {
  if (skill.origin !== 'imported') return false;
  const a = skillConfigOf(skillFormOf(skill));
  const b = skillConfigOf(form);
  const covered = (c: SkillConfig) =>
    JSON.stringify([c.tools, c.context, c.output, c.outputSchema ?? null, c.surfaces]);
  return covered(a) !== covered(b);
}

/** A free command for a duplicate of `key` (`summarize_copy`, `summarize_copy_2`, ...). */
export function duplicateSlug(key: string, taken: ReadonlySet<string>): string {
  const base = `${key}_copy`.slice(0, 32);
  if (!taken.has(base)) return base;
  for (let n = 2; n < 100; n += 1) {
    const candidate = `${base.slice(0, 32 - String(n).length - 1)}_${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return base;
}

// ---- Reads: tools, import preview, confirmation, export ---------------------------------------

export type ToolInfo = ToolList['tools'][number];

/** `GET /v1/ai/tools`: the tools a skill may use, with their effects and the user's policy. */
export async function listAiTools(api: ApiClient): Promise<ToolInfo[]> {
  return (await api.request(ToolList, 'GET', '/v1/ai/tools')).tools;
}

/** `POST /v1/ai/skills/import/preview`: what importing a `SKILL.md` would do (saves nothing). */
export function previewSkillImport(api: ApiClient, file: string): Promise<SkillImportPreview> {
  return api.request(SkillImportPreview, 'POST', '/v1/ai/skills/import/preview', { file });
}

/** `GET /v1/ai/skills/:id/confirmation`: the confirmation screen for a saved skill. */
export function skillConfirmationView(
  api: ApiClient,
  id: Id<'skl'>,
): Promise<SkillConfirmationView> {
  return api.request(SkillConfirmationView, 'GET', `/v1/ai/skills/${id}/confirmation`);
}

/** The file name a `content-disposition` header names, or a fallback. */
export function dispositionFilename(header: string | undefined, fallback: string): string {
  const match = /filename="?([^";]+)"?/i.exec(header ?? '');
  const name = match?.[1]?.trim();
  return name && /^[\w.-]+$/.test(name) ? name : fallback;
}

/**
 * `GET /v1/ai/skills/:id/export`: a skill (custom id or built-in key) as a `SKILL.md` file. A
 * built-in with `labels` output refuses (`export_not_supported`).
 */
export async function exportSkill(
  api: ApiClient,
  idOrKey: string,
): Promise<{ filename: string; text: string }> {
  let response;
  try {
    response = await api.transport.request({
      method: 'GET',
      path: `/v1/ai/skills/${encodeURIComponent(idOrKey)}/export`,
      headers: { accept: SKILL_EXPORT_CONTENT_TYPE },
    });
  } catch (error) {
    throw new ApiClientError({
      status: 0,
      code: 'network',
      message: 'The export failed',
      cause: error,
    });
  }
  if (response.status < 200 || response.status >= 300)
    throw ApiClientError.fromResponse(response.status, response.body);
  const text = typeof response.body === 'string' ? response.body : '';
  // Cross-origin the header may not be exposed: name the file as the server does,
  // `<slug>-SKILL.md`, from the file's own slug.
  const slug = /^\s+slug:\s*([a-z][a-z0-9_]{1,31})\s*$/m.exec(text)?.[1];
  const header = response.headers['content-disposition'];
  return { filename: dispositionFilename(header, slug ? `${slug}-SKILL.md` : 'SKILL.md'), text };
}

// ---- Words -------------------------------------------------------------------------------------

export const EFFECT_NOTES: Record<ToolEffect, string> = {
  read: 'Reads your mail or calendar',
  additive: 'Adds things (drafts, reminders)',
  write: 'Changes mail (labels, archive, snooze)',
  external: 'Acts outside CoPhrase',
  send: 'Sends email (always asks)',
};

/** A skill command refusal (`details.code`, else the error code) as a sentence. */
export function skillErrorText(reason: string | undefined, code?: string): string {
  switch (reason) {
    case 'slug_taken':
      return 'Another skill already uses that command. Choose another.';
    case 'custom_skill_limit':
      return 'You have 50 skills, the most there can be. Delete one to add another.';
    case 'output_not_allowed':
      return 'Custom skills can’t apply labels. Use an AI label instead.';
    case 'output_schema_not_allowed':
      return 'Structured output keeps the schema it came with; it can’t be written here.';
    case 'unknown_tool':
      return 'One of the tools doesn’t exist any more. Remove it and save again.';
    case 'tools_need_text_output':
      return 'A skill that uses tools answers with text.';
    case 'approval_without_tool':
      return '“Always allow” is only for tools the skill uses.';
    case 'tool_always_asks':
      return 'Sending always asks; it can’t be always allowed.';
    case 'revision_mismatch':
      return 'This skill changed elsewhere. Reopen it and try again.';
    case 'skill_not_confirmed':
      return 'Confirm this imported skill before it runs.';
    case 'imported_approvals':
      return 'An imported skill is confirmed without “always allow”. Confirm it first, then allow tools.';
    case 'export_not_supported':
      return 'This skill can’t be exported.';
    case 'skill_file_too_large':
      return 'That file is too large. A SKILL.md file is at most 64 KB.';
    case 'skill_file_unsafe':
      return 'That file uses YAML features that aren’t allowed (tags, anchors or aliases), or hidden characters.';
    case 'skill_file_invalid':
      return 'That file isn’t a valid SKILL.md.';
    case 'invalid_config':
      return 'This skill’s settings aren’t valid any more. Edit and save it.';
  }
  if (code === 'conflict' || code === 'revision_mismatch')
    return 'This skill changed elsewhere. Reload it and try again.';
  if (code === 'not_found') return 'That skill no longer exists.';
  if (code === 'forbidden') return 'You can’t change that skill.';
  if (code === 'network') return 'Can’t reach the server. Try again.';
  return 'Couldn’t save the skill.';
}
