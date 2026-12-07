// SPDX-License-Identifier: AGPL-3.0-only

// Conformance scenario driver for the Gmail fake (label model: "move" adds a label, drops INBOX).
import { Readable } from 'node:stream';
import type { OutgoingMessage } from '../adapter.ts';
import type { ComposeInput, ScenarioDriver } from '../conformance.ts';
import { buildOutgoingMessage } from '../mime-build.ts';
import type { GmailFake } from './fake.ts';

export function createGmailScenarioDriver(fake: GmailFake): ScenarioDriver {
  return {
    reset: () => Promise.resolve(fake.reset()),
    inboxId: () => Promise.resolve('INBOX'),
    createFolder: (name) => Promise.resolve(fake.createLabel(name)),
    addMessage: (input, folderProviderId) =>
      Promise.resolve(
        fake.insertMessage(input, { labelIds: [folderProviderId ?? 'INBOX', 'UNREAD'] }),
      ),
    setFlags: (id, flags) => {
      const add: string[] = [];
      const remove: string[] = [];
      if (flags.unread !== undefined) (flags.unread ? add : remove).push('UNREAD');
      if (flags.starred !== undefined) (flags.starred ? add : remove).push('STARRED');
      fake.modifyMessage(id, { add, remove });
      return Promise.resolve();
    },
    move: (id, to) => Promise.resolve(fake.modifyMessage(id, { add: [to], remove: ['INBOX'] })),
    remove: (id) => Promise.resolve(fake.deleteMessage(id)),
    // messages.trash: the TRASH label replaces INBOX.
    trash: (id) => Promise.resolve(fake.modifyMessage(id, { add: ['TRASH'], remove: ['INBOX'] })),
    expireCursors: () => Promise.resolve(fake.expireHistory()),
    inspect: (id) => {
      const message = fake.getMessage(id);
      if (!message) return Promise.resolve(null);
      const labels = new Set(message.labelIds);
      return Promise.resolve({
        unread: labels.has('UNREAD'),
        starred: labels.has('STARRED'),
        folderProviderIds: message.labelIds.filter((label) => label !== 'UNREAD'),
      });
    },
    drafts: () =>
      Promise.resolve(
        fake.draftList().map(({ subject, rfcMessageId }) => ({ subject, rfcMessageId })),
      ),
    sentCopies: (rfcMessageId) => Promise.resolve(fake.sentCopies(rfcMessageId)),
    delivered: (rfcMessageId) => {
      const delivery = fake.delivery(rfcMessageId);
      return Promise.resolve(
        delivery && {
          to: delivery.to,
          cc: delivery.cc,
          bccHeader: delivery.bccHeader,
          envelope: delivery.envelope,
        },
      );
    },
    discardDraftElsewhere: (rfcMessageId) => {
      fake.discardDraftByMessageId(rfcMessageId);
      return Promise.resolve();
    },
    setMaxMessageBytes: (bytes) => Promise.resolve(fake.setMaxMessageBytes(bytes)),
  };
}

/** An `OutgoingMessage` from conformance input, with both raw forms (Gmail sends raw MIME). */
export function gmailOutgoing(input: ComposeInput): OutgoingMessage {
  return buildOutgoingMessage({
    ...input,
    replyTo: [],
    attachments: input.attachments.map((attachment) => ({
      filename: attachment.filename,
      mimeType: attachment.mimeType,
      size: attachment.content.byteLength,
      inline: attachment.inline,
      contentId: attachment.contentId,
      open: () => Readable.from([attachment.content]),
    })),
  });
}
