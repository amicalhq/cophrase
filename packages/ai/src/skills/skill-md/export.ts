// SPDX-License-Identifier: AGPL-3.0-only

// Export: a custom skill row, or a built-in as it runs for the caller (its prompt and effective
// config), written as a `SKILL.md` file. Approvals, memories, ids, revisions, origin and override
// state are not written, so the file carries nothing private to this install.
import { BuiltInSkillKey, SkillConfig } from '@cophrase/contracts';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import { idSchema, type Id } from '@cophrase/ids';
import { ServerError } from '@cophrase/server';
import { customRowById } from '../custom.ts';
import { loadSkill } from '../overrides.ts';
import { serializeSkill } from './format.ts';

interface UserRef {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
}

export interface SkillExport {
  /** A safe file name for the download. */
  filename: string;
  text: string;
}

/** `idOrKey`: the caller's custom skill id, or a built-in's key. */
export async function exportSkillFile(
  db: Executor,
  ctx: UserRef,
  idOrKey: string,
): Promise<SkillExport> {
  const builtIn = BuiltInSkillKey.safeParse(idOrKey);
  if (builtIn.success) {
    const skill = await loadSkill(db, ctx, builtIn.data);
    if (!skill) throw new ServerError('not_found', 'No such skill');
    // The labeling pass owns `labels` output; a custom skill cannot have it, so the file could
    // never be imported.
    if (skill.config.output === 'labels') {
      throw new ServerError('bad_request', 'This skill cannot be exported', {
        code: 'export_not_supported',
      });
    }
    // A built-in key is not a usable slug for a custom skill, so the copy gets its own.
    const slug = `${skill.key}_copy`;
    return {
      filename: `${slug}-SKILL.md`,
      text: serializeSkill({
        name: skill.name,
        description: skill.description,
        prompt: skill.prompt,
        slug,
        config: skill.config,
      }),
    };
  }
  const id = idSchema('skl').safeParse(idOrKey);
  if (!id.success) throw new ServerError('bad_request', 'Invalid skill id');
  const row = await customRowById(db, ctx, id.data);
  if (!row?.slug || row.prompt === null) throw new ServerError('not_found', 'No such skill');
  const config = SkillConfig.safeParse(row.config);
  if (!config.success) {
    throw new ServerError('bad_request', 'This skill’s config is not valid', {
      code: 'invalid_config',
    });
  }
  return {
    filename: `${row.slug}-SKILL.md`,
    text: serializeSkill({
      name: row.name,
      description: row.description,
      prompt: row.prompt,
      slug: row.slug,
      config: config.data,
    }),
  };
}
