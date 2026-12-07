// SPDX-License-Identifier: AGPL-3.0-only

// The dock's chat instance and how it picks up runs that continue after an approval. A decision
// can be taken while a turn is streaming; its continuation then waits in the transport and is
// streamed once the chat is idle. The continuation arrives as a message of its own (its `start`
// chunk carries `<runId>-r<segment>`), never appended to the assistant turn on screen.
import type { AiChatTransport, AiUIMessage } from '@cophrase/client';
import { Chat } from '@ai-sdk/react';

/** Streams the next announced continuation when the chat is idle; true when one started. */
export function resumeIfIdle(chat: Chat<AiUIMessage>, transport: AiChatTransport): boolean {
  if (!transport.hasPendingResume()) return false;
  if (chat.status !== 'ready' && chat.status !== 'error') return false;
  void chat.resumeStream();
  return true;
}

export function createDockChat(
  transport: AiChatTransport,
  onTurnFinished: () => void = () => {},
): Chat<AiUIMessage> {
  const chat: Chat<AiUIMessage> = new Chat<AiUIMessage>({
    id: 'ai-dock',
    transport,
    onFinish: () => {
      onTurnFinished();
      // The status settles after this callback; continue on the next tick.
      setTimeout(() => resumeIfIdle(chat, transport), 0);
    },
  });
  return chat;
}
