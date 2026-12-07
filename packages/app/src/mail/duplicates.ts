// SPDX-License-Identifier: AGPL-3.0-only

// The page's inputs to the merged views' winner rule (`findDuplicates`, @cophrase/client): who
// is viewing, and which mailboxes are delegated (`mail.mailboxes.delegated` of the installed
// extensions). A leaf module, so the mail stores and the screens can all reach it.
import { findDuplicates, type MailboxDuplicates } from '@cophrase/client';
import type { Mailbox } from '@cophrase/contracts';
import { installedExtensions, logExtensionFailure } from '../extension/install.ts';

let viewer: string | null = null;
const listeners = new Set<() => void>();

const changed = () => {
  for (const listener of listeners) listener();
};

/** The person using the app (their own copy of an account wins). */
export function setMailViewer(userId: string): void {
  if (viewer === userId) return;
  viewer = userId;
  changed();
}

export function mailViewer(): string | null {
  return viewer;
}

/** Every installed extension's feed of delegated mailboxes, with its extension's id. */
function delegatedSources() {
  return installedExtensions().flatMap((extension) => {
    const source = extension.mail?.mailboxes?.delegated;
    return source ? [{ id: extension.id, source }] : [];
  });
}

/** The delegated mailboxes the installed extensions know of. */
export function delegatedMailboxes(): Set<string> {
  const ids = new Set<string>();
  for (const { id, source } of delegatedSources()) {
    try {
      for (const mailboxId of source.ids()) ids.add(mailboxId);
    } catch (error) {
      logExtensionFailure(id, 'mail.mailboxes.delegated', error);
    }
  }
  return ids;
}

/** Calls `listener` when the viewer or the delegated mailboxes change. */
export function onDuplicateInputsChange(listener: () => void): () => void {
  listeners.add(listener);
  const feeds = delegatedSources().map(({ id, source }) => {
    try {
      return source.subscribe(listener);
    } catch (error) {
      logExtensionFailure(id, 'mail.mailboxes.delegated', error);
      return () => {};
    }
  });
  return () => {
    listeners.delete(listener);
    for (const stop of feeds) stop();
  };
}

/** The winner per account among `mailboxes`, for the current viewer. */
export function mailboxDuplicates<T extends Mailbox>(mailboxes: Iterable<T>): MailboxDuplicates<T> {
  return findDuplicates(mailboxes, { userId: viewer, delegated: delegatedMailboxes() });
}
