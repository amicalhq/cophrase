// SPDX-License-Identifier: AGPL-3.0-only

// `SKILL.md` import and export: a serializer over skill rows, the import command and the routes.
// This folder's part of the `ai` module (see ../../contribution.ts); add commands and routes
// here, not in module.ts or skills/index.ts.
//
// - `ai.skill.import { id, file }`: a disabled, unconfirmed custom skill (see import.ts).
// - `GET  /v1/ai/skills/:id/export`: a `SKILL.md` (`text/markdown`); `:id` is a custom skill id or
//   a built-in key.
// - `POST /v1/ai/skills/import/preview { file }`: what the import would do, saving nothing
//   (`SkillImportPreview`: the notes, the command name it would get, the confirmation).
// - `GET  /v1/ai/skills/:id/confirmation`: the confirmation screen's data for the caller's
//   custom skill (`SkillConfirmationView`): the same tools, context, output and surfaces.
// - `GET  /v1/ai/skills/builtin/:key`: a built-in as it runs for the caller (`BuiltInSkillView`),
//   which the skill editor opens read-only except its override fields.
import {
  BuiltInSkillKey,
  SkillConfig,
  type BuiltInSkillView,
  SKILL_EXPORT_CONTENT_TYPE,
  type SkillConfirmationView,
  type SkillImportPreview,
} from '@cophrase/contracts';
import { idSchema } from '@cophrase/ids';
import { ServerError } from '@cophrase/server';
import { z } from 'zod';
import type { AiPart } from '../../contribution.ts';
import { customRowById, rowConfirmed } from '../custom.ts';
import { loadSkill } from '../overrides.ts';
import { exportSkillFile } from './export.ts';
import {
  contextLabels,
  importSkillCommand,
  previewSkillFile,
  skillConfirmation,
} from './import.ts';

const PreviewBody = z.object({ file: z.string().min(1).max(1_000_000) });
const IdParams = z.object({ id: z.string().min(1).max(64) });

export const skillMdPart: AiPart = (deps) => ({
  commands: [importSkillCommand(deps)],
  routes: (api) => {
    api.fastify.get(
      '/v1/ai/skills/:id/export',
      { config: { apiScope: 'read', summary: 'A skill as a SKILL.md file' } },
      async (request, reply) => {
        const ctx = api.context(request);
        const params = IdParams.safeParse(request.params);
        if (!params.success) throw new ServerError('bad_request', 'Invalid skill id');
        const file = await exportSkillFile(api.db, ctx, params.data.id);
        return reply
          .type(`${SKILL_EXPORT_CONTENT_TYPE}; charset=utf-8`)
          .header('content-disposition', `attachment; filename="${file.filename}"`)
          .header('cache-control', 'no-store')
          .send(file.text);
      },
    );

    api.fastify.get(
      '/v1/ai/skills/builtin/:id',
      { config: { apiScope: 'read', summary: 'A built-in skill' } },
      async (request): Promise<BuiltInSkillView> => {
        const ctx = api.context(request);
        const params = IdParams.safeParse(request.params);
        const key = BuiltInSkillKey.safeParse(params.success ? params.data.id : '');
        if (!key.success) throw new ServerError('not_found', 'No such skill');
        const skill = await loadSkill(api.db, ctx, key.data);
        if (!skill) throw new ServerError('not_found', 'No such skill');
        return {
          key: key.data,
          name: skill.name,
          description: skill.description,
          prompt: skill.prompt,
          config: skill.config,
          enabled: skill.enabled,
        };
      },
    );

    api.fastify.post(
      '/v1/ai/skills/import/preview',
      { config: { apiScope: 'settings', summary: 'Preview a SKILL.md import' } },
      (request): Promise<SkillImportPreview> => {
        const body = PreviewBody.safeParse(request.body);
        if (!body.success) throw new ServerError('bad_request', 'Expected { file }');
        return previewSkillFile(deps, api.db, api.context(request), body.data.file);
      },
    );

    api.fastify.get(
      '/v1/ai/skills/:id/confirmation',
      { config: { apiScope: 'read', summary: 'What confirming an imported skill grants' } },
      async (request): Promise<SkillConfirmationView> => {
        const ctx = api.context(request);
        const params = IdParams.safeParse(request.params);
        const id = idSchema('skl').safeParse(params.success ? params.data.id : '');
        if (!id.success) throw new ServerError('bad_request', 'Invalid skill id');
        const row = await customRowById(api.db, ctx, id.data);
        if (!row?.slug || row.prompt === null) throw new ServerError('not_found', 'No such skill');
        const config = SkillConfig.safeParse(row.config);
        if (!config.success) {
          throw new ServerError('bad_request', 'This skill’s config is not valid', {
            code: 'invalid_config',
          });
        }
        return {
          id: row.id,
          revision: row.revision,
          confirmed: rowConfirmed(row),
          enabled: row.enabled,
          name: row.name,
          notes: [],
          description: row.description,
          prompt: row.prompt,
          slug: row.slug,
          confirmation: skillConfirmation(deps, config.data),
          contextLabels: contextLabels(config.data.context),
        };
      },
    );
  },
});

export { exportSkillFile, type SkillExport } from './export.ts';
export { parseSkillFile, serializeSkill, shown, slugFromName } from './format.ts';
export {
  contextLabels,
  freeSlug,
  mapSkillFile,
  previewSkillFile,
  skillConfirmation,
  type MappedSkill,
} from './import.ts';
