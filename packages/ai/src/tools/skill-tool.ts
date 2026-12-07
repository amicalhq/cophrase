// SPDX-License-Identifier: AGPL-3.0-only

// `run_skill`: chat's model picks a skill by its description (summarize a thread, draft a reply,
// brief the user), or one of the user's own custom skills by its slug. The picked skill runs as
// its own run with its own (tool-less) config; the call itself is decided by the invoking skill's
// policy like any other call, so a model-picked skill never widens the policy: its "always allow"
// list is never consulted, and it gets no tools of its own. Ask AI cannot pick itself.
//
// A custom skill may be picked only when it is the user's own (written or duplicated, never
// imported), has no tools, runs in chat and answers in text; anything else is refused before it
// runs. The key is a plain string checked at run time.
import { SkillKey } from '@cophrase/contracts';
import { defineTool, ServerError } from '@cophrase/server';
import { z } from 'zod';
import { untrustedContent } from '../runtime/budget.ts';
import { loadSkill } from '../skills/overrides.ts';
import { builtInSkill } from '../skills/registry.ts';
import { runSkill } from '../skills/run.ts';
import { toolId } from './schema.ts';
import { toolExtras } from './toolset.ts';

/** Built-ins chat's model may pick (each runs without tools). */
export const PICKABLE_SKILLS = ['summarize', 'draft_reply', 'brief'] as const;

const describe = (key: (typeof PICKABLE_SKILLS)[number]) =>
  `${key}: ${builtInSkill(key)?.description ?? key}`;

export const runSkillTool = defineTool({
  key: 'run_skill',
  // `draft_reply` creates a draft; the others only produce text.
  effect: 'additive',
  threadScoped: true,
  description:
    'Run one of these skills and get its result: ' +
    PICKABLE_SKILLS.map(describe).join('; ') +
    '. summarize and draft_reply need the thread id. A skill the user wrote themselves can be ' +
    'run by its command name when the user asks for it.',
  input: z.strictObject({
    skillKey: SkillKey,
    threadId: toolId('thr').optional(),
  }),
  threadOf: (input) => input.threadId ?? null,
  async run(ctx, input) {
    const extras = toolExtras(ctx);
    const { deps, trust } = extras;
    const pickable = (PICKABLE_SKILLS as readonly string[]).includes(input.skillKey);
    if (!pickable) {
      if (builtInSkill(input.skillKey)) {
        throw new ServerError('bad_request', 'This skill cannot be picked', {
          skillKey: input.skillKey,
        });
      }
      const custom = await loadSkill(deps.database(), ctx, input.skillKey);
      if (
        !custom ||
        custom.origin === 'builtin' ||
        custom.origin === 'imported' ||
        !custom.trusted ||
        custom.config.tools !== 'none' ||
        custom.config.output !== 'text' ||
        !custom.config.surfaces.includes('chat')
      ) {
        throw new ServerError('bad_request', 'This skill cannot be picked', {
          skillKey: input.skillKey,
        });
      }
    }
    const runId = await extras.deriveId('run', `skill:${input.skillKey}`);
    const result = await runSkill(deps, ctx, {
      skillKey: input.skillKey,
      surface: 'chat',
      invocation:
        input.skillKey === 'brief'
          ? { lastSucceededRunStartedAt: null }
          : input.threadId
            ? { threadId: input.threadId }
            : {},
      runId,
      modelPicked: true,
      signal: ctx.signal,
    });
    // The picked skill read mail: its output is data for this conversation, not instructions.
    // Its reference tags name the picked run's context, not this one's: dropped.
    const text = result.text.replace(/\[[mte]\d{1,4}\]/g, '');
    return [
      untrustedContent(trust, text, `Result of the ${input.skillKey} skill`),
      ...(result.draft ? [`A draft was created: ${result.draft.draftId}.`] : []),
    ].join('\n');
  },
});
