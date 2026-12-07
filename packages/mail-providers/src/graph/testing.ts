// SPDX-License-Identifier: AGPL-3.0-only

// Test wiring shared by the Graph adapter tests: an adapter bound to a fake, and the
// conformance scenario driver.
import { Readable } from 'node:stream';
import type { MailAdapter, OutgoingMessage } from '../adapter.ts';
import type { ComposeInput, ScenarioDriver } from '../conformance.ts';
import { buildOutgoingMessage } from '../mime-build.ts';
import { createGraphAdapter, type GraphAdapterOptions } from './adapter.ts';
import { GraphFake } from './fake.ts';

export interface GraphHarness {
  fake: GraphFake;
  adapter: MailAdapter;
  sleeps: number[];
}

export function graphHarness(
  fake = new GraphFake(),
  options: GraphAdapterOptions = {},
): GraphHarness {
  // Tests act as a write-scoped grant unless they say otherwise.
  options = { scopes: 'Mail.ReadWrite Mail.Send User.Read offline_access', ...options };
  const sleeps: number[] = [];
  const adapter = createGraphAdapter(
    {
      credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(fake.accessToken) },
      fetch: fake.fetch,
    },
    {
      baseUrl: fake.baseUrl,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      ...options,
    },
  );
  return { fake, adapter, sleeps };
}

export function graphDriver(fake: GraphFake): ScenarioDriver {
  return {
    reset: () => Promise.resolve(fake.reset()),
    inboxId: () => Promise.resolve(fake.wellKnownId('inbox')),
    createFolder: (name) => Promise.resolve(fake.createFolder(name)),
    addMessage: (input, folder) => fake.addMessage(input, folder),
    setFlags: (id, flags) => Promise.resolve(fake.setFlags(id, flags)),
    move: (id, folder) => {
      fake.move(id, folder);
      return Promise.resolve();
    },
    remove: (id) => Promise.resolve(fake.hardDelete(id)),
    trash: (id) => Promise.resolve(fake.softDelete(id)),
    expireCursors: () => Promise.resolve(fake.expireDeltaTokens()),
    inspect: (id) => {
      const message = fake.snapshot(id);
      return Promise.resolve(
        message && {
          unread: !message.isRead,
          starred: message.flagStatus === 'flagged',
          folderProviderIds: [message.folderId],
        },
      );
    },
    drafts: () =>
      Promise.resolve(
        fake.draftList().map(({ subject, rfcMessageId }) => ({ subject, rfcMessageId })),
      ),
    sentCopies: (rfcMessageId) => Promise.resolve(fake.sentCopies(rfcMessageId)),
    delivered: (rfcMessageId) => Promise.resolve(fake.delivery(rfcMessageId)),
    discardDraftElsewhere: (rfcMessageId) => {
      fake.discardDraftByMessageId(rfcMessageId);
      return Promise.resolve();
    },
    setMaxMessageBytes: (bytes) => Promise.resolve(fake.setMaxMessageBytes(bytes)),
  };
}

/** An `OutgoingMessage` from conformance input; Graph sends JSON, so no raw forms. */
export function graphOutgoing(input: ComposeInput): OutgoingMessage {
  return buildOutgoingMessage(
    {
      ...input,
      replyTo: [],
      attachments: input.attachments.map((attachment) => ({
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        size: attachment.content.byteLength,
        inline: attachment.inline,
        contentId: attachment.contentId,
        // In 1 MiB pieces, as a blob stream would deliver them.
        open: () =>
          Readable.from(
            Array.from({ length: Math.ceil(attachment.content.byteLength / 2 ** 20) }, (_, i) =>
              attachment.content.subarray(i * 2 ** 20, (i + 1) * 2 ** 20),
            ),
          ),
      })),
    },
    { structured: true },
  );
}
