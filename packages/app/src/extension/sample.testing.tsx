// SPDX-License-Identifier: AGPL-3.0-only

// A sample extension for tests: a "reports" page, a "reviewed" mark on threads and drafts, and
// one marker at every point of `AppExtension`. Imported by tests only; no package export lists it.
//
// The `satisfies Required<…>` checks make this file fail to compile when a field is added to
// `AppExtension` (or one of its parts, or `AppRegions`) and the sample does not set it.
//
// Where each point is checked:
// - In the mounted app (`sample-app`, `sample-workspaces`): `start` (before the first render),
//   routes, settings entries and per-workspace pages (their hooks too), both gates, every region
//   but setup's (first-run setup is off there), sidebar sections, its row in the Try section,
//   the sidebar's status line and workspace marks (badge, note, lock and locked content), row
//   marks, the notice above the mail list, the reader's additions, the composer's
//   notice, banner, `primaryAction` (and its failure), `sendOptions` (sent, and throwing),
//   `readOnly`, `sendRefused`, and `texts.errors` (a refused command's reason in a toast).
// - Through the helpers and the mail lists' inputs (`sample.dom`): the reader's `replaceThread`,
//   the action's `secondary` button, delegated mailboxes, the mailbox note, the owner names and
//   `texts.mailboxes` (the sidebar mark's label, the owner line and the details menu item on
//   Accounts).
// - Through the helpers only (`sample.dom`): the dispose `start` returns (`mountApp` has no
//   unmount), `otherMailbox`, and `texts.capabilityReasons`, `texts.aiPauseReasons` and
//   `texts.notifications`: the app itself never shows a capability reason (extensions do,
//   through `capabilityReasonText`), and the mounted tests raise no AI pause or notification
//   with the sample's reasons and kinds.
import type { FakeModule } from '@cophrase/client/testing';
import type { CommandResponse } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import type { NavSection } from '@cophrase/ui';
import { IconChartBar, IconChecklist } from '@tabler/icons-react';
import { useSearch } from '@tanstack/react-router';
import { useMemo, type ComponentType, type ReactNode } from 'react';
import { useWorkspacesCapabilities } from './index.ts';
import { serverConnection } from '../api.ts';
import { refusalError } from '../errors.ts';
import { defineExtension } from './define.ts';
import { useExtensionParams } from './links.tsx';
import type {
  AppExtension,
  AppRegions,
  AvatarLookupTexts,
  MailboxesExtension,
  MailboxTexts,
  ComposerAdditions,
  ComposerDraft,
  ComposerExtension,
  ExtensionRoute,
  ExtensionTexts,
  ListExtension,
  MailExtension,
  NotificationText,
  ReaderAdditions,
  ReaderExtension,
  ReaderThread,
  RowsExtension,
  SettingsEntry,
  SidebarExtension,
  SidebarItems,
  SidebarStatus,
  WorkspaceMark,
} from './types.ts';

/** What the sample did, in order: starts, stops, first renders, actions run, refusals taken. */
export const sampleLog: string[] = [];

/** Switches a test flips to see a point's other state. `resetSample` puts them back. */
export const sampleSwitches = {
  /** `gate` holds the frame back. */
  gateClosed: false,
  /** `contentGate` holds the page area back. */
  contentClosed: false,
  /** The reader shows the sample's body in place of the messages. */
  replaceBody: false,
  /** The reader shows the sample's notice in place of the whole thread. */
  replaceThread: false,
  /** Composers take no input. */
  readOnly: false,
  /** Every workspace is locked. */
  locked: false,
  /** Workspaces' overview pages leave out the link to the sample's per-workspace page. */
  perWorkspaceHidden: false,
  /** Composers show Send: the sample sets no `primaryAction`. */
  noPrimaryAction: false,
  /** The fake module refuses the sample's command, so `primaryAction.run` rejects. */
  reviewRefused: false,
  /** `sendOptions` throws (read when it runs). */
  sendOptionsThrows: false,
  /** The sample knows of no delegated mailbox. */
  noDelegated: false,
  /** The sidebar's status line is the sample's. */
  sidebarStatus: false,
  /** The sample's notice shows above the mail list. */
  listNotice: false,
};

const SWITCHES_OFF = Object.freeze({ ...sampleSwitches });

/** Puts every switch back. */
export function resetSampleSwitches(): void {
  Object.assign(sampleSwitches, SWITCHES_OFF);
}

/** Puts every switch back and empties the log. */
export function resetSample(): void {
  sampleLog.length = 0;
  resetSampleSwitches();
}

/** Logs the first render of `place`. */
function noteFirstRender(place: string): void {
  const entry = `render ${place}`;
  if (!sampleLog.includes(entry)) sampleLog.push(entry);
}

/** The refusal reason the sample explains and, in a composer, shows itself. */
export const SAMPLE_REASON = 'sample_review_pending';

/** The sample's text for `SAMPLE_REASON`. */
export const SAMPLE_REASON_TEXT = 'This conversation is waiting for a review.';

/** The options the sample adds to a send the person did not confirm. */
export const SAMPLE_SEND_OPTIONS = { review: 'requested' };

/** The sample's command, on the app's connection. Rejects with the refusal when refused. */
async function markReviewed(): Promise<void> {
  const response = await serverConnection().transport.request({
    method: 'POST',
    path: '/v1/commands',
    body: { id: newId('cmd'), type: 'sample_reports.mark_reviewed', payload: {} },
  });
  const answer = response.body as CommandResponse;
  if (answer.status === 'rejected') throw refusalError(answer.error);
}

/** A marker element for a place. */
function marker(name: string, text: ReactNode = name) {
  return <span data-testid={`sample-${name}`}>{text}</span>;
}

function ReportsPage() {
  const search: { range?: string } = useSearch({ strict: false });
  const range = search.range;
  return <main data-testid="sample-reports-page">Reports for {range ?? 'all time'}</main>;
}

function SharedReportPage() {
  const { token } = useExtensionParams();
  return <main data-testid="sample-shared-report">Shared report {token}</main>;
}

const routes = [
  {
    path: '/reports',
    placement: 'frame',
    component: ReportsPage,
    validateSearch: (search) => (typeof search.range === 'string' ? { range: search.range } : {}),
  },
  {
    path: '/shared-report/$token',
    placement: 'page',
    component: SharedReportPage,
    validateSearch: () => ({}),
  },
] satisfies Required<ExtensionRoute>[];

const reportsEntry = {
  id: 'reports',
  group: 'you',
  label: 'Reports',
  icon: IconChartBar,
  description: 'Numbers about your mail.',
  after: 'accounts',
  component: () => marker('reports-settings', 'Report settings'),
  useShown: () => true,
} satisfies Omit<Required<SettingsEntry>, 'perWorkspace'>;

const reviewRulesEntry = {
  id: 'review-rules',
  group: 'workspace',
  label: 'Review rules',
  icon: IconChecklist,
  description: 'When a conversation needs a review.',
  after: 'signatures',
  component: () => marker('review-rules', 'Review rules'),
  useShown: () => true,
  perWorkspace: {
    page: 'review-rules',
    title: 'Review rules',
    shown: (workspace) => workspace.role !== 'member',
    useShown: () => !sampleSwitches.perWorkspaceHidden,
    after: 'compose',
    description: 'Who reviews what',
    value: (workspace) => `${workspace.memberCount} reviewers`,
    // Where the workspace's own capabilities list the sample's, a line from them.
    useValue: (workspace) => {
      const id = workspace.organization.id;
      const own = useWorkspacesCapabilities(useMemo(() => [id], [id])).get(id);
      return own?.capabilities.sampleReports !== undefined
        ? `${workspace.memberCount} reviewers this week`
        : undefined;
    },
  } satisfies Required<NonNullable<SettingsEntry['perWorkspace']>>,
} satisfies Required<SettingsEntry>;

const regions = {
  'shell.banner': () => marker('shell.banner', 'Reports are ready'),
  'shell.overlay': () => marker('shell.overlay', ''),
  'shell.menu': () => marker('shell.menu', 'Reports'),
  'settings.ai': ({ settings }) =>
    marker('settings.ai', `Reviews use ${settings.tiers.fast === null ? 'no model' : 'AI'}`),
  'settings.account.row': ({ mailbox }) => marker('settings.account.row', mailbox.address),
  'settings.account.details': ({ mailbox }) => marker('settings.account.details', mailbox.address),
  'settings.template.editor': ({ visibility, setVisibility }) => (
    <button
      type="button"
      data-testid="sample-settings.template.editor"
      onClick={() => setVisibility(visibility === 'private' ? 'organization' : 'private')}
    >
      {visibility === 'private' ? 'Only me' : 'Every reviewer'}
    </button>
  ),
  'settings.workspaces': () => marker('settings.workspaces', 'All reviews'),
  'settings.workspace': ({ workspaceId }) => marker('settings.workspace', workspaceId),
  'settings.apps': ({ url }) => marker('settings.apps', url),
  'ai.unavailable': () => marker('ai.unavailable', 'Reviews need AI'),
  'onboarding.account': () => marker('onboarding.account', 'Review an existing inbox'),
} satisfies { [K in keyof AppRegions]: ComponentType<AppRegions[K]> };

const sections: readonly NavSection[] = Object.freeze([
  {
    id: 'sample-reports',
    label: 'Reports',
    items: [{ id: 'sample-reports-all', label: 'All reports', icon: IconChartBar }],
  },
]);

const lockedMark = {
  badge: marker('workspace-badge', 'Reviewed'),
  note: 'Reviewed every week.',
  locked: { reason: 'Reviews are being prepared.' } satisfies Required<
    NonNullable<WorkspaceMark['locked']>
  >,
  lockedContent: marker(
    'workspace-locked-content',
    <button type="button" onClick={() => void sampleLog.push('ask for review')}>
      Ask for a review
    </button>,
  ),
} satisfies Required<WorkspaceMark>;
const openMark: WorkspaceMark = { badge: lockedMark.badge, note: lockedMark.note };

function markOfWorkspace(): WorkspaceMark {
  return sampleSwitches.locked ? lockedMark : openMark;
}

/** A row the sample adds to the app's Try section. */
const tryItems: readonly SidebarItems[] = Object.freeze([
  {
    section: 'try',
    items: [{ id: 'sample-try-reviews', label: 'Start reviews', icon: IconChartBar }],
  },
]);

/** The sidebar's status line while `sidebarStatus` is on. */
export const SAMPLE_STATUS = Object.freeze({
  label: 'Reviews paused',
  reachable: false,
}) satisfies SidebarStatus;

const sidebar = {
  useSections: () => sections,
  useItems: () => tryItems,
  useWorkspaceMarks: () => markOfWorkspace,
  useStatus: () => (sampleSwitches.sidebarStatus ? SAMPLE_STATUS : undefined),
} satisfies Required<SidebarExtension>;

const texts = {
  errors: { [SAMPLE_REASON]: SAMPLE_REASON_TEXT },
  capabilityReasons: { sample_reviews_off: 'Reviews are turned off on this server.' },
  aiPauseReasons: {
    sample_review_hold: (until) => ({
      title: 'AI is on hold',
      body: until ? `Reviews resume on ${until.toISOString().slice(0, 10)}.` : 'Reviews are due.',
    }),
  },
  notifications: {
    sample_review_ready: (data): NotificationText => ({
      title: 'A review is ready',
      body: `Review ${String((data as { reviewId?: unknown }).reviewId)} is ready.`,
      threadId: null,
    }),
  },
  mailboxes: {
    workspaceOwned: 'Review desk',
    ownedBy: (owner) => `Reviewed for ${owner}`,
    detailsItem: 'Name, color and reviews…',
  } satisfies Required<MailboxTexts>,
  avatarLookup: {
    name: 'The review proxy',
    choice: 'Through the review proxy',
    description: 'The review proxy asks Gravatar and sender websites for this app.',
  } satisfies Required<AvatarLookupTexts>,
} satisfies Required<ExtensionTexts>;

function useSampleThread(thread: ReaderThread): ReaderAdditions {
  const replace = sampleSwitches.replaceBody;
  const gone = sampleSwitches.replaceThread;
  return useMemo(
    () =>
      ({
        header: marker('reader-header', `Reviewed ${thread.threadId}`),
        footer: marker('reader-footer', 'Review notes'),
        timeline: [
          {
            key: 'review',
            at: '2000-01-01T00:00:00.000Z',
            node: marker('reader-timeline', 'Review started'),
          },
        ],
        replaceBody: replace ? marker('reader-body', 'Under review') : null,
        replaceThread: gone ? marker('reader-thread', 'This review was withdrawn') : null,
        onDone: () => void sampleLog.push(`done ${thread.threadId}`),
      }) satisfies Required<ReaderAdditions>,
    [thread.threadId, replace, gone],
  );
}

function useSampleDraft({ draft }: ComposerDraft): ComposerAdditions {
  const { readOnly, noPrimaryAction } = sampleSwitches;
  return useMemo(() => {
    const additions = {
      readOnly,
      notice: marker('composer-notice', 'This reply will be reviewed.'),
      banner: marker('composer-banner', 'Review requested'),
      primaryAction: {
        label: 'Send for review',
        disabled: false,
        run: async () => {
          sampleLog.push(`review ${draft.id}`);
          await markReviewed();
        },
        secondary: {
          label: 'Send now',
          run: () => {
            sampleLog.push(`send now ${draft.id}`);
            return Promise.resolve();
          },
        },
      } satisfies Required<NonNullable<ComposerAdditions['primaryAction']>>,
      sendOptions: (confirmed) => {
        if (sampleSwitches.sendOptionsThrows) throw new Error('Review options are not ready.');
        return confirmed ? { review: 'skipped' } : SAMPLE_SEND_OPTIONS;
      },
      otherMailbox: true,
    } satisfies Required<ComposerAdditions>;
    if (!noPrimaryAction) return additions;
    const { primaryAction: _dropped, ...withoutAction } = additions;
    return withoutAction;
  }, [draft.id, readOnly, noPrimaryAction]);
}

const reviewedMark = () => marker('row-mark', 'Reviewed');

/** The mailbox the sample reviews for several people: a delegated mailbox. */
export const SAMPLE_DELEGATED_MAILBOX = 'mbx_sample_reviews';

/** A user whose name the sample knows, as a mailbox owner. */
export const SAMPLE_OWNER = 'usr_sample_owner';

const delegatedListeners = new Set<() => void>();

/** Tells the app's lists the sample's delegated mailboxes changed (after flipping a switch). */
export function sampleDelegatedChanged(): void {
  for (const listener of delegatedListeners) listener();
}

const mailboxes = {
  delegated: {
    ids: () => (sampleSwitches.noDelegated ? [] : [SAMPLE_DELEGATED_MAILBOX]),
    subscribe: (listener) => {
      delegatedListeners.add(listener);
      return () => void delegatedListeners.delete(listener);
    },
  } satisfies Required<NonNullable<MailboxesExtension['delegated']>>,
  useNote: () => (mailbox) =>
    mailbox.id === SAMPLE_DELEGATED_MAILBOX ? 'reviewed by 2 people' : undefined,
  useOwnerName: () => (userId) => (userId === SAMPLE_OWNER ? 'Dana Reviewer' : undefined),
} satisfies Required<MailboxesExtension>;

const mail = {
  reader: { useThread: useSampleThread } satisfies Required<ReaderExtension>,
  list: {
    useNotice: () =>
      sampleSwitches.listNotice ? marker('list-notice', '2 reviews wait for you') : null,
  } satisfies Required<ListExtension>,
  rows: { useMarks: () => reviewedMark } satisfies Required<RowsExtension>,
  composer: {
    useDraft: useSampleDraft,
    sendRefused: (draftId, error) => {
      const reason = (error as { details?: { reason?: unknown } } | null)?.details?.reason;
      sampleLog.push(`refusal ${draftId} ${String(reason)}`);
      return reason === SAMPLE_REASON;
    },
  } satisfies Required<ComposerExtension>,
  mailboxes,
} satisfies Required<MailExtension>;

const fields = {
  id: 'sample-reports',
  start: () => {
    sampleLog.push('start');
    return () => void sampleLog.push('stop');
  },
  routes,
  settings: [reportsEntry, reviewRulesEntry],
  gate: ({ children }) => {
    noteFirstRender('gate');
    return sampleSwitches.gateClosed ? (
      marker('gate-closed', 'Reports are loading')
    ) : (
      <div data-testid="sample-gate">{children}</div>
    );
  },
  contentGate: ({ children }) =>
    sampleSwitches.contentClosed ? (
      marker('content-closed', 'Pick a report')
    ) : (
      <div data-testid="sample-content-gate">{children}</div>
    ),
  regions,
  sidebar,
  texts,
  mail,
} satisfies Required<AppExtension>;

export const sampleExtension: AppExtension = defineExtension(fields);

/**
 * The server side of the sample, for the fake server: a capability, a command (refused while
 * `reviewRefused` is on) and a route.
 */
export const sampleFakeModule: FakeModule = {
  id: 'sample-reports',
  capabilities: () => ({ sampleReports: { version: 1 } }),
  command: (command) => {
    if (command.type !== 'sample_reports.mark_reviewed') return undefined;
    if (!sampleSwitches.reviewRefused)
      return { id: command.id, status: 'applied', result: { reviewed: true } };
    return {
      id: command.id,
      status: 'rejected',
      error: { code: 'conflict', message: 'Refused.', details: { reason: SAMPLE_REASON } },
    };
  },
  route: (request) =>
    request.method === 'GET' && request.path === '/v1/sample-reports'
      ? {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: { reports: [{ id: 'weekly', range: request.query.get('range') ?? 'week' }] },
        }
      : undefined,
};

/** Selects every marker the sample renders. */
export const SAMPLE_MARKERS = '[data-testid^="sample-"]';
