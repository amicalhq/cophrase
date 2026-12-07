// SPDX-License-Identifier: AGPL-3.0-only

// Natural-language rules: the internal `compile_rule` task that turns a sentence into an
// automation draft (never saved by the server). This folder's part of the `ai` module (see
// ../contribution.ts); add commands, entities, jobs and routes here, not in module.ts.
//
// `POST /v1/ai/automations/compile { text }` answers `CompileAutomationResult`: the draft (always
// `suggest`) with the labels it needs created first and notes, or `{ refused, notes }`. The editor
// shows it; the user saves it with `mail.label.create` and `ai.automation.create`.
import type { CompileAutomationResult } from '@cophrase/contracts';
import type { AiPart } from '../contribution.ts';
import { compileRule } from './compile.ts';

export const compilePart: AiPart = (deps) => ({
  routes: (api) => {
    api.fastify.post(
      '/v1/ai/automations/compile',
      {
        config: {
          apiScope: ['settings', 'read'],
          summary: 'Turn a description into an automation',
        },
      },
      (request): Promise<CompileAutomationResult> =>
        compileRule(deps, api.context(request), request.body),
    );
  },
});

export { compileRule, RETRY_WINDOW_MS } from './compile.ts';
export {
  CompileAnswer,
  CompileAnswerShape,
  constrainCompileIds,
  finishAnswer,
  type CompileEnvironment,
  type CompileOutcome,
} from './answer.ts';
export { COMPILE_SYSTEM, compilePrompt, type CompileInputs } from './prompt.ts';
