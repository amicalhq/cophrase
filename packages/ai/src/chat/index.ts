// SPDX-License-Identifier: AGPL-3.0-only

// The chat endpoint, streaming as user-addressed `ai_chat` server events.
// This folder's part of the `ai` module (see ../contribution.ts); add commands, entities, jobs
// and routes here, not in module.ts.
import type { AiPart } from '../contribution.ts';
import { chatRoutes } from './chat.ts';

export const chatPart: AiPart = (deps) => ({ routes: chatRoutes(deps) });

export {
  chatModelMessages,
  chatRoutes,
  MAX_CHAT_PART_CHARS,
  startChat,
  manualSends,
  type AiChatChunk,
  type AiChatEvent,
  type ChatOptions,
  type ChatPublisher,
  type ChatRunLogLine,
  type ChatStart,
} from './chat.ts';
export {
  CHAT_FLUSH_CHARS,
  CHAT_FLUSH_MS,
  ChatTextStream,
  type ChatTextChunk,
  type ChatTextStreamOptions,
} from './stream.ts';
