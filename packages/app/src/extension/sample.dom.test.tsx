// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment jsdom
// The sample extension through the helpers screens read: each point's value comes out of its
// helper with the sample installed, and nothing comes out with an empty list.
import { describeNotification } from '@cophrase/client';
import type { AiSettings, Mailbox, NotificationData, WorkspaceSummary } from '@cophrase/contracts';
import { act, createRef, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppRouter } from '../app.tsx';
import { extensionSendOptions, primaryButton } from '../compose/composer-additions.ts';
import { pausedText } from '../ai/settings/paused-banner.tsx';
import {
  aiErrorMessage,
  capabilityReasonText,
  reasonText,
  refusalError,
  refusalMessage,
  userMessage,
} from '../errors.ts';
import { groupSettingsItems, useExtensionSettingsItems } from '../routes/settings/layout.tsx';
import { extensionWorkspaceLinks, isWorkspacePage } from '../routes/settings/workspaces.tsx';
import { perWorkspacePage } from '../workspace/settings-links.ts';
import {
  installedExtensions,
  installExtensions,
  startExtensions,
  uninstallExtensions,
} from './install.ts';
import type { AppExtension, AppRegions, ComposerDraft, ReaderThread } from './types.ts';
import {
  composerSendRefused,
  ExtensionContentGate,
  ExtensionGate,
  extensionSettings,
  extensionTexts,
  Region,
  accountDetailsLabel,
  ownedByLine,
  useComposerAdditions,
  useMailboxNotes,
  useMailboxOwnerNames,
  useMailListNotice,
  useReaderAdditions,
  useRowMarks,
  useSidebarItems,
  useSidebarSections,
  useSidebarStatus,
  useWorkspaceMarks,
  workspaceOwnedLabel,
} from './use.tsx';
import {
  delegatedMailboxes,
  mailboxDuplicates,
  onDuplicateInputsChange,
} from '../mail/duplicates.ts';
import {
  resetSample,
  SAMPLE_DELEGATED_MAILBOX,
  SAMPLE_OWNER,
  sampleDelegatedChanged,
  SAMPLE_MARKERS,
  SAMPLE_REASON,
  SAMPLE_REASON_TEXT,
  SAMPLE_STATUS,
  sampleExtension,
  sampleLog,
  sampleSwitches,
} from './sample.testing.tsx';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  uninstallExtensions();
  resetSample();
});

function render(node: ReactNode) {
  act(() => root.render(node));
}

/** What `hook` returns when called in a rendering component. */
function probe<T>(hook: () => T): T {
  const seen: T[] = [];
  function Probe() {
    seen.push(hook());
    return null;
  }
  render(<Probe />);
  return seen.at(-1)!;
}

const markers = () =>
  [...container.querySelectorAll(SAMPLE_MARKERS)].map((element) =>
    element.getAttribute('data-testid'),
  );

const thread: ReaderThread = {
  threadId: 'thr_sample',
  mailboxId: 'mbx_sample',
  mailboxOwnerId: 'usr_sample',
};
const composer: ComposerDraft = {
  draft: {
    id: 'drf_sample',
    threadId: 'thr_sample',
    mailboxId: 'mbx_sample',
    userId: 'usr_sample',
  },
  session: {} as ComposerDraft['session'],
  state: {} as ComposerDraft['state'],
  rootRef: createRef<HTMLElement>(),
  resend: () => {},
};
const mailbox = { id: 'mbx_sample', address: 'reports@example.com' } as unknown as Mailbox;
const workspace = (role: WorkspaceSummary['role']): WorkspaceSummary => ({
  organization: { id: 'org_sample', name: 'Example', slug: 'example', logo: null },
  home: false,
  access: { state: 'ok', reason: '', until: null },
  role,
  memberCount: 2,
});
const refusal = { code: 'conflict', message: 'Refused.', details: { reason: SAMPLE_REASON } };
const reviewReady = {
  kind: 'sample_review_ready',
  reviewId: 'weekly',
} as unknown as NotificationData;

/** Every place with the props its call site passes. */
function AllRegions() {
  const props: { [K in keyof AppRegions]: AppRegions[K] } = {
    'shell.banner': {},
    'shell.overlay': {},
    'shell.menu': {},
    'settings.ai': { settings: { tiers: { fast: null } } as AiSettings, save: async () => {} },
    'settings.account.row': { mailbox, label: 'Reports' },
    'settings.account.details': { mailbox, label: 'Reports' },
    'settings.template.editor': { template: null, visibility: 'private', setVisibility: () => {} },
    'settings.workspaces': {},
    'settings.workspace': { workspaceId: 'org_sample' },
    'settings.apps': { url: 'http://127.0.0.1:4400/mcp' },
    'ai.unavailable': { workspaceId: 'org_sample' },
    'onboarding.account': {},
  };
  return (
    <>
      {(Object.keys(props) as (keyof AppRegions)[]).map((name) => (
        <Region key={name} name={name} {...props[name]} />
      ))}
    </>
  );
}

describe('the sample extension', () => {
  it('passes the shape checks and installs as one extension', () => {
    installExtensions([sampleExtension]);
    expect(installedExtensions()).toEqual([sampleExtension]);
  });

  it('starts once and stops when uninstalled', () => {
    installExtensions([sampleExtension]);
    startExtensions();
    expect(sampleLog).toEqual(['start']);
    uninstallExtensions();
    expect(sampleLog).toEqual(['start', 'stop']);
  });

  it('adds its pages and settings pages to the app router, and none without it', () => {
    const paths = (extensions: readonly AppExtension[]) =>
      Object.keys(createAppRouter(extensions).routesByPath);
    const added = paths([sampleExtension]).filter((path) => !paths([]).includes(path));
    expect(added.sort()).toEqual([
      '/reports',
      '/settings/reports',
      '/settings/review-rules',
      '/shared-report/$token',
    ]);
  });

  it('renders a component at every place, in the order of the places', () => {
    installExtensions([sampleExtension]);
    render(<AllRegions />);
    expect(markers()).toEqual([
      'sample-shell.banner',
      'sample-shell.overlay',
      'sample-shell.menu',
      'sample-settings.ai',
      'sample-settings.account.row',
      'sample-settings.account.details',
      'sample-settings.template.editor',
      'sample-settings.workspaces',
      'sample-settings.workspace',
      'sample-settings.apps',
      'sample-ai.unavailable',
      'sample-onboarding.account',
    ]);
    expect(container.textContent).toContain('reports@example.com');
    expect(container.textContent).toContain('org_sample');
    expect(container.textContent).toContain('http://127.0.0.1:4400/mcp');
    expect(container.textContent).toContain('Reviews use no model');
    expect(container.textContent).toContain('Only me');
  });

  it('wraps the frame in its gate and the page area in its content gate', () => {
    installExtensions([sampleExtension]);
    render(
      <ExtensionGate>
        <nav>frame</nav>
        <ExtensionContentGate>
          <p>page</p>
        </ExtensionContentGate>
      </ExtensionGate>,
    );
    expect(container.innerHTML).toBe(
      '<div data-testid="sample-gate"><nav>frame</nav>' +
        '<div data-testid="sample-content-gate"><p>page</p></div></div>',
    );
  });

  it('holds back what its gates wrap while they are closed', () => {
    installExtensions([sampleExtension]);
    sampleSwitches.contentClosed = true;
    render(
      <ExtensionContentGate>
        <p>page</p>
      </ExtensionContentGate>,
    );
    expect(container.innerHTML).toBe(
      '<span data-testid="sample-content-closed">Pick a report</span>',
    );
    sampleSwitches.gateClosed = true;
    render(
      <ExtensionGate>
        <p>frame</p>
      </ExtensionGate>,
    );
    expect(container.innerHTML).toBe(
      '<span data-testid="sample-gate-closed">Reports are loading</span>',
    );
  });

  it('lists its settings entries in the settings sidebar, placed by `after`', () => {
    installExtensions([sampleExtension]);
    expect(extensionSettings().map((entry) => entry.id)).toEqual(['reports', 'review-rules']);
    const items = probe(() => useExtensionSettingsItems('/settings/reports'));
    expect(items).toMatchObject([
      { id: 'reports', label: 'Reports', group: 'you', after: 'accounts', active: true },
      { id: 'review-rules', group: 'workspace', after: 'signatures', active: false },
    ]);
    const groups = groupSettingsItems(
      [
        { id: 'accounts', group: 'you', label: 'Accounts', icon: items[0]!.icon },
        { id: 'appearance', group: 'you', label: 'Appearance', icon: items[0]!.icon },
        { id: 'signatures', group: 'workspace', label: 'Signatures', icon: items[0]!.icon },
        { id: 'privacy', group: 'workspace', label: 'Privacy', icon: items[0]!.icon },
      ],
      items,
    );
    expect(groups.map((group) => group.items.map((item) => item.id))).toEqual([
      ['accounts', 'reports', 'appearance'],
      ['signatures', 'review-rules', 'privacy'],
    ]);
  });

  it('has a page in each workspace for its per-workspace entry, shown by `shown`', () => {
    installExtensions([sampleExtension]);
    expect(isWorkspacePage('review-rules')).toBe(true);
    expect(isWorkspacePage('reports')).toBe(false);
    expect(perWorkspacePage('review-rules')).toBe('review-rules');
    expect(extensionWorkspaceLinks(workspace('admin'))).toEqual([
      {
        id: 'review-rules',
        label: 'Review rules',
        page: 'review-rules',
        after: 'compose',
        description: 'Who reviews what',
        value: '2 reviewers',
      },
    ]);
    expect(extensionWorkspaceLinks(workspace('member'))).toEqual([]);
  });

  it('adds its sidebar sections and marks every workspace', () => {
    installExtensions([sampleExtension]);
    expect(probe(useSidebarSections).map((section) => section.id)).toEqual(['sample-reports']);
    expect(
      probe(useSidebarItems).map(({ section, items }) => [section, items.map((item) => item.id)]),
    ).toEqual([['try', ['sample-try-reviews']]]);
    const open = probe(useWorkspaceMarks)('org_sample');
    expect(open).toMatchObject({ note: 'Reviewed every week.' });
    expect(open?.locked).toBeUndefined();
    sampleSwitches.locked = true;
    expect(probe(useWorkspaceMarks)('org_sample')?.locked).toEqual({
      reason: 'Reviews are being prepared.',
    });
  });

  it("adds a header, footer, timeline entry, body and Done to the reader's thread", () => {
    installExtensions([sampleExtension]);
    const additions = probe(() => useReaderAdditions(thread));
    expect(Object.keys(additions).sort()).toEqual(['footer', 'header', 'onDone', 'timeline']);
    // A body of null shows the messages, so it is left out.
    expect(additions).not.toHaveProperty('replaceBody');
    // Keys carry the extension's id as a prefix.
    expect((additions.timeline ?? []).map((entry) => entry.key)).toEqual([
      `${sampleExtension.id}:review`,
    ]);
    additions.onDone?.();
    expect(sampleLog).toEqual(['done thr_sample']);
    sampleSwitches.replaceBody = true;
    render(<>{probe(() => useReaderAdditions(thread)).replaceBody}</>);
    expect(markers()).toEqual(['sample-reader-body']);
  });

  it('shows its notice in place of the whole thread', () => {
    installExtensions([sampleExtension]);
    expect(probe(() => useReaderAdditions(thread))).not.toHaveProperty('replaceThread');
    sampleSwitches.replaceThread = true;
    render(<>{probe(() => useReaderAdditions(thread)).replaceThread}</>);
    expect(markers()).toEqual(['sample-reader-thread']);
  });

  it('names its delegated mailboxes to the merged views, with their change feed', () => {
    installExtensions([sampleExtension]);
    expect([...delegatedMailboxes()]).toEqual([SAMPLE_DELEGATED_MAILBOX]);
    let calls = 0;
    const stop = onDuplicateInputsChange(() => (calls += 1));
    sampleSwitches.noDelegated = true;
    sampleDelegatedChanged();
    expect(calls).toBe(1);
    expect([...delegatedMailboxes()]).toEqual([]);
    stop();
    sampleDelegatedChanged();
    expect(calls).toBe(1);
    // Two copies of one account: the delegated one wins over the older one.
    sampleSwitches.noDelegated = false;
    const copy = (id: string, createdAt: string) =>
      ({
        id,
        organizationId: 'org_sample',
        provider: 'gmail',
        address: 'reviews@example.com',
        status: 'ready',
        createdAt,
      }) as unknown as Mailbox;
    const older = copy('mbx_older', '2026-01-01T00:00:00Z');
    const delegated = copy(SAMPLE_DELEGATED_MAILBOX, '2026-02-01T00:00:00Z');
    expect(mailboxDuplicates([older, delegated]).winnerOf.get('mbx_older')?.id).toBe(
      SAMPLE_DELEGATED_MAILBOX,
    );
  });

  it('adds a line about its delegated mailbox and none about others', () => {
    installExtensions([sampleExtension]);
    const noteOf = probe(useMailboxNotes);
    expect(noteOf({ ...mailbox, id: SAMPLE_DELEGATED_MAILBOX })).toBe('reviewed by 2 people');
    expect(noteOf(mailbox)).toBeUndefined();
  });

  it('names the mailbox owners it knows and none other', () => {
    installExtensions([sampleExtension]);
    const nameOf = probe(useMailboxOwnerNames);
    expect(nameOf(SAMPLE_OWNER)).toBe('Dana Reviewer');
    expect(nameOf('usr_other')).toBeUndefined();
  });

  it('asks the next extension when an owner lookup throws, and logs it', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const thrower: AppExtension = {
      id: 'thrower',
      mail: {
        mailboxes: {
          useOwnerName: () => () => {
            throw new Error('No names yet.');
          },
        },
      },
    };
    installExtensions([thrower, sampleExtension]);
    expect(probe(useMailboxOwnerNames)(SAMPLE_OWNER)).toBe('Dana Reviewer');
    expect(log.mock.calls.map((call): unknown => call[0])).toEqual([
      'Extension "thrower" failed in mail.mailboxes.useOwnerName; it is left out there.',
    ]);
    log.mockRestore();
  });

  it("sets the sidebar's status line while its switch is on, and keeps the app's otherwise", () => {
    installExtensions([sampleExtension]);
    expect(probe(useSidebarStatus)).toBeUndefined();
    sampleSwitches.sidebarStatus = true;
    expect(probe(useSidebarStatus)).toBe(SAMPLE_STATUS);
  });

  it('takes the status line from the first extension that returns one', () => {
    const first = { label: 'First', reachable: true };
    installExtensions([
      { id: 'quiet', sidebar: { useStatus: () => undefined } },
      { id: 'first', sidebar: { useStatus: () => first } },
      sampleExtension,
    ]);
    sampleSwitches.sidebarStatus = true;
    expect(probe(useSidebarStatus)).toBe(first);
  });

  it('shows its notice above the mail list while its switch is on, and none otherwise', () => {
    installExtensions([sampleExtension]);
    expect(probe(useMailListNotice)).toBeNull();
    sampleSwitches.listNotice = true;
    render(<>{probe(useMailListNotice)}</>);
    expect(markers()).toEqual(['sample-list-notice']);
    expect(container.textContent).toBe('2 reviews wait for you');
  });

  it('shows only the first notice above the mail list that shows something', () => {
    installExtensions([
      { id: 'empty', mail: { list: { useNotice: () => false } } },
      sampleExtension,
      { id: 'later', mail: { list: { useNotice: () => <b>later</b> } } },
    ]);
    sampleSwitches.listNotice = true;
    render(<>{probe(useMailListNotice)}</>);
    expect(markers()).toEqual(['sample-list-notice']);
    expect(container.textContent).toBe('2 reviews wait for you');
  });

  it('marks every row', () => {
    installExtensions([sampleExtension]);
    const marksOf = probe(useRowMarks);
    render(<>{marksOf('thr_sample')}</>);
    expect(markers()).toEqual(['sample-row-mark']);
  });

  it("adds a notice, banner, action and send options to a composer's draft", () => {
    installExtensions([sampleExtension]);
    const additions = probe(() => useComposerAdditions(composer));
    expect(additions).toMatchObject({ otherMailbox: true });
    expect(additions.readOnly).toBeUndefined();
    const button = primaryButton({
      action: additions.primaryAction,
      readOnly: false,
    });
    expect(button).toMatchObject({ kind: 'action', label: 'Send for review', disabled: false });
    const secondary = (button as Extract<typeof button, { kind: 'action' }>).secondary;
    expect(secondary?.label).toBe('Send now');
    expect(extensionSendOptions(additions, false)).toEqual({ options: { review: 'requested' } });
    expect(extensionSendOptions(additions, true)).toEqual({ options: { review: 'skipped' } });
    sampleSwitches.readOnly = true;
    const readOnly = probe(() => useComposerAdditions(composer));
    expect(
      primaryButton({
        action: readOnly.primaryAction,
        readOnly: readOnly.readOnly === true,
      }),
    ).toMatchObject({ disabled: true });
  });

  it('takes the refusals it shows itself and leaves the others to the composer', () => {
    installExtensions([sampleExtension]);
    expect(composerSendRefused('drf_sample', refusalError(refusal))).toBe(true);
    expect(composerSendRefused('drf_sample', new Error('offline'))).toBe(false);
    expect(sampleLog).toEqual([
      `refusal drf_sample ${SAMPLE_REASON}`,
      'refusal drf_sample undefined',
    ]);
  });

  it('names mailboxes the viewer does not own and the account details item', () => {
    installExtensions([sampleExtension]);
    expect(workspaceOwnedLabel()).toBe('Review desk');
    expect(ownedByLine('Dana')).toBe('Reviewed for Dana');
    expect(accountDetailsLabel()).toBe('Name, color and reviews…');
    expect(extensionTexts().avatarLookup).toEqual(sampleExtension.texts?.avatarLookup);
  });

  it("keeps the app's line when an owner line throws, and logs it", () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const thrower: AppExtension = {
      id: 'thrower',
      texts: {
        mailboxes: {
          ownedBy: () => {
            throw new Error('No words yet.');
          },
        },
      },
    };
    installExtensions([thrower]);
    expect(ownedByLine('Dana')).toBe('Owned by Dana');
    expect(workspaceOwnedLabel()).toBe('Workspace mailbox');
    expect(log.mock.calls.map((call): unknown => call[0])).toEqual([
      'Extension "thrower" failed in texts.mailboxes.ownedBy; it is left out there.',
    ]);
    log.mockRestore();
  });

  it('adds its texts to the error, AI, capability, pause and notification tables', () => {
    installExtensions([sampleExtension]);
    const text = SAMPLE_REASON_TEXT;
    expect(reasonText(SAMPLE_REASON)).toBe(text);
    expect(userMessage(refusalError(refusal))).toBe(text);
    expect(refusalMessage(refusal)).toBe(text);
    expect(aiErrorMessage(SAMPLE_REASON)).toBe(text);
    expect(capabilityReasonText('sample_reviews_off')).toBe(
      'Reviews are turned off on this server.',
    );
    expect(pausedText('sample_review_hold', '2026-03-02T09:00:00.000Z')).toBe(
      'AI is on hold: Reviews resume on 2026-03-02.',
    );
    // What the web notifier passes its describer.
    expect(describeNotification(reviewReady, true, Date.now(), extensionTexts())).toEqual({
      title: 'A review is ready',
      body: 'Review weekly is ready.',
      threadId: null,
    });
  });
});

describe('with an empty list', () => {
  it('every helper returns nothing and every place renders nothing', () => {
    installExtensions([]);
    render(
      <ExtensionGate>
        <ExtensionContentGate>
          <AllRegions />
          <p>page</p>
        </ExtensionContentGate>
      </ExtensionGate>,
    );
    expect(container.innerHTML).toBe('<p>page</p>');
    expect(extensionSettings()).toEqual([]);
    expect(probe(() => useExtensionSettingsItems('/settings/reports'))).toEqual([]);
    expect(isWorkspacePage('review-rules')).toBe(false);
    expect(extensionWorkspaceLinks(workspace('admin'))).toEqual([]);
    expect(probe(useSidebarSections)).toEqual([]);
    expect(probe(useWorkspaceMarks)('org_sample')).toBeUndefined();
    expect(probe(() => useReaderAdditions(thread))).toEqual({});
    expect(probe(useMailboxNotes)(mailbox)).toBeUndefined();
    expect(probe(useMailboxOwnerNames)(SAMPLE_OWNER)).toBeUndefined();
    expect(workspaceOwnedLabel()).toBe('Workspace mailbox');
    expect(ownedByLine('Dana')).toBe('Owned by Dana');
    expect(accountDetailsLabel()).toBe('Name and color…');
    expect(delegatedMailboxes().size).toBe(0);
    expect(probe(useRowMarks)('thr_sample')).toBeNull();
    expect(probe(useSidebarStatus)).toBeUndefined();
    expect(probe(useMailListNotice)).toBeNull();
    expect(probe(() => useComposerAdditions(composer))).toEqual({});
    expect(composerSendRefused('drf_sample', refusalError(refusal))).toBe(false);
    expect(extensionTexts()).toEqual({
      errors: {},
      capabilityReasons: {},
      aiPauseReasons: {},
      notifications: {},
      mailboxes: {},
      avatarLookup: {},
    });
    expect(userMessage(refusalError(refusal))).toBe('Refused.');
    expect(aiErrorMessage(SAMPLE_REASON)).toBe('AI couldn’t finish. Try again.');
    expect(capabilityReasonText('sample_reviews_off')).toBe('Not available here.');
    expect(pausedText('sample_review_hold', null)).toBe('AI is paused.');
    expect(describeNotification(reviewReady, true, Date.now(), extensionTexts())).toBeNull();
    expect(sampleLog).toEqual([]);
  });
});
