// SPDX-License-Identifier: AGPL-3.0-only

// `message`: the invoked message (access checked).
import { AI_LIMITS } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { readableMessage } from '@cophrase/mail';
import {
  withBodies,
  type ContextBuilder,
  type ContextLoader,
  type LoadContextInput,
} from './builder.ts';

async function loadMessage(
  input: LoadContextInput,
  builder: ContextBuilder,
  messageId: Id<'msg'>,
): Promise<void> {
  const message = await readableMessage(input.ctx, input.db, messageId);
  const items = await withBodies(input.db, input.ctx.organizationId, [message]);
  builder.addMessages(items, 'Email message:', AI_LIMITS.messageContextTokens);
}

export const messageLoader: ContextLoader<'message'> = async (_spec, input, builder) => {
  if (input.invocation.messageId) await loadMessage(input, builder, input.invocation.messageId);
};
