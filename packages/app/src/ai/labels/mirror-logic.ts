// SPDX-License-Identifier: AGPL-3.0-only

// Text for the Gmail label mirror: where an app label shows up in Gmail and what each mirror's
// status and error code mean. Kept apart from the component so it can be unit tested.
import type { Label, LabelMirror } from '@cophrase/contracts';

/** How Gmail shows the mirror of an app label: a label `<name>` inside a label called `AI`. */
export function gmailLabelName(name: string): string {
  return `AI › ${name}`;
}

/**
 * Whether the toggle is shown: the user's own app label, and a Gmail mailbox exists (or the label
 * is already mirrored, so it can still be turned off).
 */
export function canMirror(
  label: Pick<Label, 'ownerType' | 'source' | 'syncToProvider'>,
  hasGmail: boolean,
): boolean {
  return label.source === 'app' && label.ownerType === 'user' && (hasGmail || label.syncToProvider);
}

export interface MirrorLine {
  tone: 'ok' | 'waiting' | 'error';
  text: string;
}

/** One line per mirror: what is going on in that mailbox and, for an error, what to do. */
export function mirrorLine(
  mirror: Pick<LabelMirror, 'status' | 'errorCode'>,
  name: string,
): MirrorLine {
  const shown = gmailLabelName(name);
  if (mirror.status === 'active') return { tone: 'ok', text: `In Gmail as “${shown}”.` };
  const code = mirror.errorCode;
  if (mirror.status === 'pending') {
    if (code === 'no_write_access') {
      return {
        tone: 'waiting',
        text: 'Waiting: this mailbox doesn’t allow changes yet (reconnect it with write access). It is created once it does.',
      };
    }
    return { tone: 'waiting', text: `Being created in Gmail as “${shown}”…` };
  }
  switch (code) {
    case 'name_taken':
      return {
        tone: 'error',
        text: `Gmail already has a label named “${shown}”, so it was left alone. Rename this label, or delete or rename the one in Gmail, to mirror it.`,
      };
    case 'no_write_access':
      return {
        tone: 'error',
        text: 'This mailbox is connected without write access, so labels can’t be created in it.',
      };
    case 'forbidden':
      return {
        tone: 'error',
        text: 'Gmail refused to create the label (this mailbox isn’t yours to change).',
      };
    case 'not_supported':
      return { tone: 'error', text: 'This kind of mailbox can’t show mirrored labels.' };
    case null:
    case undefined:
      return { tone: 'error', text: 'Couldn’t create the label in Gmail.' };
    default:
      return { tone: 'error', text: `Couldn’t create the label in Gmail (${code}).` };
  }
}
