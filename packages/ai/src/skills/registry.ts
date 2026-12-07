// SPDX-License-Identifier: AGPL-3.0-only

// The built-in skill registry (code), how a user's override (`ai.ai_skills` row with `key`)
// changes a built-in, and the shape every runnable skill takes (`ResolvedSkill`): a built-in with
// its override, or one of the user's custom skills (a row with `slug`, its own prompt and whole
// config; see custom.ts). An override may switch a built-in off, pick its tier and hold its
// per-skill "always allow" tool approvals; the prompt, context, output and surfaces stay the
// built-in's.
//
// The module declares them on its `skills` registry field; only the `ai` module declares skills,
// so the registry is the list assembled in `builtins/index.ts`, one file per built-in (the server
// exposes no cross-module skill lookup).
import type { BuiltInSkillKey, SkillConfig, SkillOrigin } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { BUILT_IN_SKILL_DEFINITIONS } from './builtins/index.ts';

export { BUILT_IN_SKILL_DEFINITIONS };

/** Same shape as the server's `ModuleSkill` declaration. */
export interface BuiltInSkill {
  key: BuiltInSkillKey;
  name: string;
  /** Shown to the model when chat picks a skill by description, and in settings. */
  description: string;
  prompt: string;
  config: SkillConfig;
}

/** Instruction presets of `rewrite` (`settings.preset`); `custom` takes `settings.instruction`. */
export const REWRITE_PRESETS = {
  shorter: 'Make it shorter. Keep every fact, request and date.',
  clearer: 'Make it clearer and easier to follow. Keep the meaning and the tone.',
  friendlier: 'Make it friendlier and warmer, without becoming informal or longer.',
  fix_grammar: 'Fix spelling, grammar and punctuation only. Change nothing else.',
  custom: '',
} as const;
export type RewritePreset = keyof typeof REWRITE_PRESETS;

const BY_KEY = new Map<string, BuiltInSkill>(BUILT_IN_SKILL_DEFINITIONS.map((s) => [s.key, s]));

export function builtInSkill(key: string): BuiltInSkill | undefined {
  return BY_KEY.get(key);
}

/** The override fields a user may change on a built-in skill (`ai.skill.set_override`). */
export interface SkillOverride {
  enabled: boolean;
  config: Partial<SkillConfig>;
  revision: number;
}

/**
 * A skill as it runs for one user: a built-in with the user's override, or a custom skill.
 * `key` is the built-in key or the custom skill's slug (what runs store as `skill_key`).
 */
export interface ResolvedSkill extends Omit<BuiltInSkill, 'key'> {
  key: string;
  enabled: boolean;
  /** The row's revision (0 for a built-in without override); stored on runs as `skill_revision`. */
  revision: number;
  /** `builtin`, or the custom row's origin (`own`, `duplicate`, `imported`). */
  origin: 'builtin' | Exclude<SkillOrigin, 'override'>;
  /** The custom skill's row (null for a built-in); stored on runs as `skill_id`. */
  id: Id<'skl'> | null;
  /**
   * False for an imported skill: its prompt is untrusted content (the run starts untrusted, so
   * the floors apply) and it runs only once confirmed.
   */
  trusted: boolean;
  /** Imported skills: the user confirmed this revision's tools, context, output and surfaces. */
  confirmed: boolean;
}

/** How the approval policy treats a skill's tool calls (`policy.ts`, rule 4). */
export function skillTrustOf(skill: Pick<ResolvedSkill, 'origin'>): 'builtin' | 'custom' {
  return skill.origin === 'builtin' ? 'builtin' : 'custom';
}

/**
 * A built-in with the user's override applied. Only `tier` and `toolApprovals` are taken from the
 * override's config; anything else a stored row carries is ignored.
 */
export function resolveSkill(skill: BuiltInSkill, override?: SkillOverride | null): ResolvedSkill {
  const config: SkillConfig = {
    ...skill.config,
    ...(override?.config.tier ? { tier: override.config.tier } : {}),
    toolApprovals: { ...skill.config.toolApprovals, ...override?.config.toolApprovals },
  };
  return {
    ...skill,
    config,
    enabled: override?.enabled ?? true,
    revision: override?.revision ?? 0,
    origin: 'builtin',
    id: null,
    trusted: true,
    confirmed: true,
  };
}
