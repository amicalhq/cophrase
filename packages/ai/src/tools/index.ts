// SPDX-License-Identifier: AGPL-3.0-only

// The tool registry built from module declarations and the typed tool wrappers.
// This folder's part of the `ai` module (see ../contribution.ts); add commands, entities, jobs
// and routes here, not in module.ts.
//
// The module declares the mail and calendar wrappers (calendar ones only when the calendar
// module is composed) and `run_skill` on its `tools` field; the registry holds those and any
// other loaded module's declarations.
import type { AiPart } from '../contribution.ts';
import { skillServices } from '../skills/services.ts';
import { calendarTools } from './calendar.ts';
import { MAIL_TOOLS } from './mail.ts';
import { runSkillTool } from './skill-tool.ts';

export const toolsPart: AiPart = (deps) => ({
  tools: [
    ...MAIL_TOOLS,
    ...(deps.options.calendar ? calendarTools(() => skillServices(deps).calendar) : []),
    runSkillTool,
  ],
});

export { calendarTools } from './calendar.ts';
export {
  archiveThreadTool,
  createDraftTool,
  getMessageTool,
  getThreadTool,
  labelThreadTool,
  listLabelsTool,
  MAIL_TOOLS,
  markReadTool,
  hasOrOperator,
  searchMailTool,
  sendDraftTool,
  setReminderTool,
  snoozeThreadTool,
  TOOL_MAIL_TOKENS,
  TOOL_MESSAGE_TOKENS,
} from './mail.ts';
export {
  buildToolRegistry,
  registryOf,
  threadsOfCall,
  ToolRegistry,
  type RegisteredTool,
} from './registry.ts';
export { PICKABLE_SKILLS, runSkillTool } from './skill-tool.ts';
export {
  buildToolSet,
  commandResult,
  tagCitations,
  toolExtras,
  TRUSTED_OUTPUT_TOOLS,
  untrustedOutput,
  type AiToolExtras,
  type ToolSetInput,
} from './toolset.ts';
