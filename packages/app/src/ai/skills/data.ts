// SPDX-License-Identifier: AGPL-3.0-only

// The skill screens' data: the synced `ai_skill` collection (built-in overrides and the user's
// own skills), the tool list, and skill commands that keep the server's refusal code.
import {
  createAiSkillCollection,
  customSlashCommands,
  isCustomSkill,
  listAiTools,
  skillErrorText,
  type SlashCommand,
  type ToolInfo,
} from '@cophrase/client';
import type { AiSkill, BuiltInSkillKey } from '@cophrase/contracts';
import { useLiveQuery } from '@tanstack/react-db';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { serverConnection } from '../../api.ts';
import { runAiCommand } from '../settings/api.ts';
import { refusalInfo } from '../../command-error.ts';
import { UserFacingError } from '../../errors.ts';

let skills: ReturnType<typeof createAiSkillCollection> | undefined;

/** The caller's skill rows (created and preloaded on first use). */
export function aiSkills() {
  if (!skills) {
    skills = createAiSkillCollection(serverConnection().api);
    void skills.preload();
  }
  return skills;
}

export interface SkillRows {
  /** The user's own skills, by name. */
  custom: AiSkill[];
  /** Overrides of built-ins, by key. */
  overrides: Map<BuiltInSkillKey, AiSkill>;
  ready: boolean;
}

export function useSkills(): SkillRows {
  const { data, isReady } = useLiveQuery({ query: (q) => q.from({ skill: aiSkills() }) });
  return useMemo(() => {
    const custom = data.filter(isCustomSkill).sort((a, b) => a.name.localeCompare(b.name));
    const overrides = new Map<BuiltInSkillKey, AiSkill>();
    for (const row of data) if (row.key) overrides.set(row.key as BuiltInSkillKey, row);
    return { custom, overrides, ready: isReady };
  }, [data, isReady]);
}

/** The dock's slash commands for the user's own chat skills. */
export function useCustomSlashCommands(): SlashCommand[] {
  const { custom } = useSkills();
  return useMemo(() => customSlashCommands(custom), [custom]);
}

/** The tools a skill may use (`GET /v1/ai/tools`). */
export function useAiTools(): { tools: ToolInfo[]; error: boolean } {
  const result = useQuery({
    queryKey: ['ai', 'tools'],
    queryFn: () => listAiTools(serverConnection().api),
    staleTime: 60_000,
  });
  return { tools: result.data ?? [], error: result.isError };
}

/** A skill refusal or a failed skill read, as a sentence. */
export function describeSkillError(error: unknown): string {
  const { code, reason } = refusalInfo(error);
  const text = skillErrorText(reason, code);
  // A refusal without a known code (a field the contract refused): the server's own sentence.
  if (text === skillErrorText(undefined) && code === 'bad_request' && error instanceof Error)
    return error.message || text;
  return text;
}

/** Sends a skill command; a refusal throws an Error whose message is for the user. */
export async function runSkillCommand<T = unknown>(type: string, payload: object): Promise<T> {
  try {
    return await runAiCommand<T>(type, payload);
  } catch (error) {
    throw new UserFacingError(describeSkillError(error), { cause: error });
  }
}
