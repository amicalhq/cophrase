// SPDX-License-Identifier: AGPL-3.0-only

// The composer's decisions from what extensions add: the button in Send's place, whether Send
// may run, and the options the send command carries. Additions come from sample extensions
// through `useComposerAdditions`, as the composer reads them.
import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installExtensions, uninstallExtensions } from '../extension/install.ts';
import type { AppExtension, ComposerAdditions, ComposerDraft } from '../extension/types.ts';
import { useComposerAdditions } from '../extension/use.tsx';
import { extensionSendOptions, primaryButton, sendAllowed } from './composer-additions.ts';

afterEach(() => uninstallExtensions());

const input: ComposerDraft = {
  draft: { id: 'drf_1', threadId: 'thr_1', mailboxId: 'mbx_1', userId: 'usr_1' },
  session: {} as ComposerDraft['session'],
  state: {} as ComposerDraft['state'],
  rootRef: createRef<HTMLElement>(),
  resend: () => {},
};

/** What the composer reads for `input` with `extensions` installed. */
function additionsWith(...extensions: AppExtension[]): ComposerAdditions {
  if (extensions.length > 0) installExtensions(extensions);
  let result: ComposerAdditions | undefined;
  function Probe() {
    result = useComposerAdditions(input);
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return result!;
}

const sample = (id: string, additions: ComposerAdditions): AppExtension => ({
  id,
  mail: { composer: { useDraft: () => additions } },
});

describe('with no extension', () => {
  it('shows plain Send and adds nothing to the send', () => {
    const additions = additionsWith();
    expect(additions).toEqual({});
    const button = primaryButton({
      action: additions.primaryAction,
      readOnly: false,
    });
    expect(button).toEqual({ kind: 'send', label: 'Send', disabled: false });
    expect(sendAllowed(button)).toBe(true);
    expect(extensionSendOptions(additions, false)).toEqual({});
    expect(extensionSendOptions(additions, true)).toEqual({});
  });
});

describe('with a sample extension', () => {
  it('passes readOnly, notice and banner through to the composer', () => {
    const additions = additionsWith(
      sample('sample', {
        readOnly: true,
        notice: <p data-testid="sample-notice">Locked for review</p>,
        banner: <p data-testid="sample-banner">Visible to reviewers</p>,
      }),
    );
    expect(additions.readOnly).toBe(true);
    expect(renderToStaticMarkup(<>{additions.notice}</>)).toContain('Locked for review');
    expect(renderToStaticMarkup(<>{additions.banner}</>)).toContain('Visible to reviewers');
    // Read-only disables Send and its shortcut.
    const button = primaryButton({ action: undefined, readOnly: true });
    expect(button).toEqual({ kind: 'send', label: 'Send', disabled: true });
    expect(sendAllowed(button)).toBe(false);
  });

  it('puts an action with `run` in Send’s place; Send itself does not run', async () => {
    const run = vi.fn(() => Promise.resolve());
    const additions = additionsWith(
      sample('sample', { primaryAction: { label: 'Request review', run } }),
    );
    const button = primaryButton({
      action: additions.primaryAction,
      readOnly: false,
    });
    expect(button).toMatchObject({ kind: 'action', label: 'Request review', disabled: false });
    expect(sendAllowed(button)).toBe(false);
    await (button as Extract<typeof button, { kind: 'action' }>).run();
    expect(run).toHaveBeenCalledOnce();
  });

  it('relabels Send for an action without `run`', () => {
    const additions = additionsWith(
      sample('sample', { primaryAction: { label: 'Send for review' } }),
    );
    const button = primaryButton({
      action: additions.primaryAction,
      readOnly: false,
    });
    expect(button).toEqual({ kind: 'send', label: 'Send for review', disabled: false });
    expect(sendAllowed(button)).toBe(true);
  });

  it('disables the button for a disabled action', () => {
    const additions = additionsWith(
      sample('sample', {
        primaryAction: { label: 'Waiting', disabled: true, run: () => Promise.resolve() },
      }),
    );
    expect(primaryButton({ action: additions.primaryAction, readOnly: false })).toMatchObject({
      kind: 'action',
      disabled: true,
    });
    const relabelled = primaryButton({
      action: { label: 'Waiting', disabled: true },
      readOnly: false,
    });
    expect(relabelled).toEqual({ kind: 'send', label: 'Waiting', disabled: true });
    expect(sendAllowed(relabelled)).toBe(false);
  });

  it('adds a quieter second button after an action', async () => {
    const again = vi.fn(() => Promise.resolve());
    const additions = additionsWith(
      sample('sample', {
        primaryAction: {
          label: 'Queued',
          disabled: true,
          run: () => Promise.resolve(),
          secondary: { label: 'Send now', run: again },
        },
      }),
    );
    const button = primaryButton({ action: additions.primaryAction, readOnly: false });
    expect(button).toMatchObject({ kind: 'action', disabled: true });
    const secondary = (button as Extract<typeof button, { kind: 'action' }>).secondary;
    expect(secondary?.label).toBe('Send now');
    await secondary?.run();
    expect(again).toHaveBeenCalledOnce();
  });

  it('adds its options to the send, told whether the user confirmed', () => {
    const additions = additionsWith(
      sample('sample', { sendOptions: (confirmed) => ({ review: { confirmed } }) }),
    );
    expect(extensionSendOptions(additions, false)).toEqual({
      options: { review: { confirmed: false } },
    });
    expect(extensionSendOptions(additions, true)).toEqual({
      options: { review: { confirmed: true } },
    });
  });

  it('adds nothing when the extension has no options for this send', () => {
    expect(
      extensionSendOptions(additionsWith(sample('sample', { sendOptions: () => undefined })), true),
    ).toEqual({});
    uninstallExtensions();
    expect(
      extensionSendOptions(additionsWith(sample('sample', { sendOptions: () => ({}) })), true),
    ).toEqual({});
  });

  it('passes on options that throw, so the composer does not send', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const additions = additionsWith(
      sample('sample', {
        sendOptions: () => {
          throw new Error('options');
        },
      }),
    );
    expect(() => extensionSendOptions(additions, false)).toThrow('options');
    vi.restoreAllMocks();
  });

  it('allows another mailbox when the extension says so', () => {
    expect(additionsWith(sample('sample', { otherMailbox: true })).otherMailbox).toBe(true);
  });
});
