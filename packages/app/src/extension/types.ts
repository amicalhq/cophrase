// SPDX-License-Identifier: AGPL-3.0-only

// The app's extension API (`@cophrase/app/extension`): what an extension can add to the screens.
// An extension is plain data (an `AppExtension` object) that the shell passes to `mountApp`
// (`MountOptions.extensions`); the app reads the installed list through the helpers in
// `use.tsx`. Every member is optional, and with no extensions (the default, and what the desktop
// app mounts) each place shows only the app's own content. Built-in entries and extension
// entries share types (`NavSection`, `NavItem`, `TimelineExtra`), so an extension hands the frame
// the same objects the app uses.
import type {
  DraftSession,
  DraftSessionState,
  NotificationTextContext,
  ShownNotification,
} from '@cophrase/client';
import type {
  AiSettings,
  Draft,
  Mailbox,
  SendOptions,
  Template,
  WorkspaceSummary,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { NavItem, NavSection } from '@cophrase/ui';
import type { ComponentType, ReactNode, RefObject } from 'react';
import type { TimelineExtra } from '../mail/timeline-order.ts';

/** One extension of the app: the pages, places, hooks and texts it adds. */
export interface AppExtension {
  /** Lowercase kebab-case, unique in the list. */
  id: string;
  /** Runs once when the app mounts, before the first render. Returns what undoes it. */
  start?: () => void | (() => void);
  /** Pages outside settings. */
  routes?: readonly ExtensionRoute[];
  /** Settings pages, each with its sidebar entry. */
  settings?: readonly SettingsEntry[];
  /**
   * Wraps the frame and every page in it. Renders `children` when the app may show.
   *
   * At its place the router, the query client, the appearance (theme), tooltips and toasts are
   * available. The frame's own providers (workspaces, keyboard, shell slots) sit inside it and are
   * not there yet; until the session and workspaces load, the frame shows its own launch screen.
   */
  gate?: ComponentType<{ children: ReactNode }>;
  /** Wraps the page area of the frame. Settings pages are not wrapped. */
  contentGate?: ComponentType<{ children: ReactNode }>;
  /** One component per named place. */
  regions?: { readonly [K in keyof AppRegions]?: ComponentType<AppRegions[K]> };
  sidebar?: SidebarExtension;
  texts?: ExtensionTexts;
  /** Points inside mail. */
  mail?: MailExtension;
}

/** A page of an extension, outside settings. */
export interface ExtensionRoute {
  /** The full path with router parameters, such as `/reports/$reportId`. Not under `/settings`. */
  path: string;
  /**
   * `frame`: inside the app frame, behind `gate`. `page`: on its own, with no frame and no gate.
   */
  placement: 'frame' | 'page';
  component: ComponentType;
  /** Checks and narrows the query string, as the router's `validateSearch`. */
  validateSearch?: (search: Record<string, unknown>) => Record<string, unknown>;
}

/** The groups of the settings sidebar. */
export type SettingsGroupId =
  'you' | 'workspace' | 'preferences' | 'calendar' | 'ai' | 'integrations';

/** A settings page and its sidebar entry. */
export interface SettingsEntry {
  /** The page's path segment (`/settings/<id>`) and its key in the sidebar. */
  id: string;
  group: SettingsGroupId;
  label: string;
  icon: NavItem['icon'];
  /** One line under the page title. */
  description?: string;
  /** The id of the entry this one follows in its group. Last when omitted. */
  after?: string;
  component: ComponentType;
  /**
   * Whether the entry shows now. A hook. Shown always when omitted.
   * An error it throws is not caught: it takes its caller down.
   */
  useShown?: () => boolean;
  /**
   * With several workspaces, also a page of each workspace
   * (`/settings/workspaces/<workspace>/<page>`), linked from the workspace's overview page. The
   * page answers at its path whatever `shown` or `useShown` say; they decide only the link.
   * `shown` and `value` are plain functions, not hooks. `after`: the row of the overview page
   * its link follows, another entry's per-workspace page; last when omitted. `description`: one
   * line under the link's label. `value`: a short value at the end of the link's row, such as a
   * count.
   */
  perWorkspace?: {
    page?: string;
    title?: string;
    shown?: (workspace: WorkspaceSummary) => boolean;
    /**
     * Like `shown`, but a hook, so it may read the app's data for the workspace (its
     * capabilities, say). Called on every render of the workspace's overview page; with `shown`
     * too, the link shows when both say so.
     * An error it throws is not caught: it takes its caller down.
     */
    useShown?: (workspace: WorkspaceSummary) => boolean;
    after?: string;
    description?: string;
    value?: (workspace: WorkspaceSummary) => string | undefined;
    /**
     * Like `value`, but a hook: the short value at the end of the link's row on the workspace's
     * overview page. Called on every render of that page; a value it returns wins over `value`'s.
     * An error it throws is not caught: it takes its caller down.
     */
    useValue?: (workspace: WorkspaceSummary) => string | undefined;
  };
}

/** The app's named places, and the props a component gets in each. */
export interface AppRegions {
  /** Above the page area, after the built-in notices. */
  'shell.banner': Record<never, never>;
  /** Mounted once in the frame: dialogs and watchers that render nothing in place. */
  'shell.overlay': Record<never, never>;
  /** Items of the account menu, before Settings. */
  'shell.menu': Record<never, never>;
  /** Settings → AI, before the built-in cards. */
  'settings.ai': { settings: AiSettings; save: (patch: Partial<AiSettings>) => Promise<void> };
  /** Settings → Accounts, beside each account's own controls. `label`: the name it shows with. */
  'settings.account.row': { mailbox: Mailbox; label: string };
  /**
   * The account dialog, after its name, color and unified-views card and before its automatic
   * replies. `label`: the name the account shows with.
   */
  'settings.account.details': { mailbox: Mailbox; label: string };
  /**
   * Settings → Templates, in the template editor, before its Cancel and Save buttons: choices
   * about who the template is for. `template`: the template edited, null for a new one.
   * `visibility`: what the editor saves it with; `setVisibility` changes that.
   */
  'settings.template.editor': {
    template: Template | null;
    visibility: Template['visibility'];
    setVisibility: (visibility: Template['visibility']) => void;
  };
  /** With several workspaces: after the list of workspaces in the settings sidebar. */
  'settings.workspaces': Record<never, never>;
  /** With several workspaces: at the end of a workspace's overview page. */
  'settings.workspace': { workspaceId: Id<'org'> };
  /**
   * Settings → Apps, where the server reports an MCP address apps reach over the network: inside
   * the Connected apps section, under that address. `url`: the address.
   */
  'settings.apps': { url: string };
  /** Inside the notice shown when AI has nothing to run on. */
  'ai.unavailable': { workspaceId?: Id<'org'> };
  /** Setup's first step, under the provider buttons, while no mailbox is linked. */
  'onboarding.account': Record<never, never>;
}

/** Additions to the sidebar of the frame. */
export interface SidebarExtension {
  /**
   * Sections of the sidebar: shown after the app's main sections and before the Views, Labels
   * and Folders sections. A hook.
   * An error it throws is not caught: it takes its caller down.
   */
  useSections?: () => readonly NavSection[];
  /**
   * Rows for the app's own sections, by section id (`inbox`, `try`, `views`, `folders`): each
   * goes at the start of that section's rows, and a section shows once it has a row. Rows for a
   * section the app doesn't show are left out. A hook.
   * An error it throws is not caught: it takes its caller down.
   */
  useItems?: () => readonly SidebarItems[];
  /**
   * Marks for a workspace, wherever one is listed. A hook that returns a lookup.
   * An error it throws is not caught: it takes its caller down.
   */
  useWorkspaceMarks?: () => (workspaceId: Id<'org'>) => WorkspaceMark | undefined;
  /**
   * The sidebar's status line, at its foot: the first extension, in list order, that returns a
   * value replaces the app's own label and tone. Undefined keeps the app's own. A hook.
   * An error it throws is not caught: it takes its caller down.
   */
  useStatus?: () => SidebarStatus | undefined;
}

/** What the sidebar's status line shows. */
export interface SidebarStatus {
  label: string;
  /** False shows the line muted, as when the server can't be reached. */
  reachable: boolean;
}

/** Rows an extension adds to one of the app's sidebar sections. */
export interface SidebarItems {
  /** The id of the section. */
  section: string;
  items: readonly NavItem[];
}

/** What is shown with a workspace wherever it is listed. */
export interface WorkspaceMark {
  /** Shown beside the workspace's name. */
  badge?: ReactNode;
  /** One line under the name on the workspace's settings page. */
  note?: string;
  /** The workspace cannot be used right now. `reason` is shown where its content would be. */
  locked?: { reason: string };
  /**
   * Shown in place of a locked workspace's pages on its settings page, instead of
   * `locked.reason` (which still shows where its accounts would be). May carry actions. Shown
   * only while the workspace is locked: by `locked`, or by the server suspending it.
   */
  lockedContent?: ReactNode;
}

/** Points inside mail. An area with points of its own has a key of this kind. */
export interface MailExtension {
  reader?: ReaderExtension;
  list?: ListExtension;
  rows?: RowsExtension;
  composer?: ComposerExtension;
  mailboxes?: MailboxesExtension;
}

/** Points about the mail list as a whole. */
export interface ListExtension {
  /**
   * A notice above the mail list: the first extension, in list order, that returns a node shows
   * it in place of the app's own notice (accounts that need attention). Null keeps the app's own.
   * A hook, called on every render of the list.
   * An error it throws is not caught: it takes its caller down.
   */
  useNotice: () => ReactNode | null;
}

/** Points about the mailboxes the app lists. */
export interface MailboxesExtension {
  /**
   * Delegated mailboxes the extension knows of (ones whose owner granted other people rights on
   * them), and a feed that calls `listener` when they change. Merged views prefer such a copy of
   * an account after the viewer's own, and the sidebar's list of mailboxes leaves them out: the
   * extension lists them itself. Not a hook; `ids` is read often and should be cheap.
   */
  delegated?: {
    ids: () => Iterable<Id<'mbx'>>;
    subscribe: (listener: () => void) => () => void;
  };
  /**
   * A short line about a mailbox where copies of one account are compared (the dialog that keeps
   * one copy), in place of the app's own. Undefined keeps the app's line. A hook that returns a
   * lookup.
   * An error it throws is not caught: it takes its caller down.
   */
  useNote?: () => (mailbox: Mailbox) => string | undefined;
  /**
   * The name of a mailbox's owner by their user id, where a mailbox someone else owns is listed
   * (Settings → Accounts). Undefined keeps the app's own words. A hook that returns a lookup.
   * An error it throws is not caught: it takes its caller down.
   */
  useOwnerName?: () => (userId: string) => string | undefined;
}

/** The thread open in the reader. */
export interface ReaderThread {
  threadId: Id<'thr'>;
  /** The thread's mailbox, when known (not before the thread loads). */
  mailboxId: Id<'mbx'> | undefined;
  /** The mailbox's owner, when known. */
  mailboxOwnerId: string | null | undefined;
}

/** What an extension adds to the reader for one thread. */
export interface ReaderAdditions {
  /** Above the messages. */
  header?: ReactNode;
  /** Under the messages. */
  footer?: ReactNode;
  /** Entries placed between the messages by time. */
  timeline?: readonly TimelineExtra[];
  /** Shown in place of the messages. */
  replaceBody?: ReactNode;
  /**
   * Shown in place of the whole thread (its heading, actions, messages and reply bar): the thread
   * can no longer be read here.
   */
  replaceThread?: ReactNode;
  /** Runs in place of the reader's Done. */
  onDone?: () => void;
}

export interface ReaderExtension {
  /**
   * Called on every render of the reader for the open thread. A hook.
   * An error it throws is not caught: it takes its caller down.
   */
  useThread: (thread: ReaderThread) => ReaderAdditions;
}

export interface RowsExtension {
  /**
   * Called once per list, not once per row. Returns the marks of a thread, or null. A hook.
   * An error it throws is not caught: it takes its caller down.
   */
  useMarks: () => (threadId: Id<'thr'>) => ReactNode;
}

/** The draft open in a composer. */
export interface ComposerDraft {
  draft: Pick<Draft, 'id' | 'threadId' | 'mailboxId' | 'userId'>;
  /** The composer's draft session: it saves, locks while someone else edits, and flushes. */
  session: DraftSession;
  /** The session's state as this render shows it. */
  state: DraftSessionState;
  rootRef: RefObject<HTMLElement | null>;
  /** Sends again, confirmed, after a refusal the user chose to override. */
  resend: () => void;
}

/** What an extension adds to a composer for one draft. */
export interface ComposerAdditions {
  /** The composer shows the draft but takes no input. */
  readOnly?: boolean;
  /** At the top of the composer, in place of its own notice: one notice shows at a time. */
  notice?: ReactNode;
  /** A line that stays while composing. */
  banner?: ReactNode;
  /**
   * Takes the place of Send. Without `run` it is Send under another label. `secondary` is a
   * quieter button after it.
   */
  primaryAction?: {
    label: string;
    disabled?: boolean;
    run?: () => Promise<void>;
    secondary?: { label: string; run: () => Promise<void> };
  };
  /**
   * Merged into the send command's options: JSON values, within the limits of `SendOptions`.
   * `confirmed`: the user chose to send anyway.
   */
  sendOptions?: (confirmed: boolean) => SendOptions | undefined;
  /** The draft may send from a mailbox that is not in the caller's own list. */
  otherMailbox?: boolean;
}

export interface ComposerExtension {
  /**
   * Called on every render of an open composer. A hook.
   * An error it throws is not caught: it takes its caller down.
   */
  useDraft: (input: ComposerDraft) => ComposerAdditions;
  /** A refused send. True when the extension shows the refusal itself. Not a hook. */
  sendRefused?: (draftId: Id<'drf'>, error: unknown) => boolean;
}

/** The text of a shown notification: its title, body and what a click opens. */
export type NotificationText = Omit<ShownNotification, 'id'>;

/** Texts an extension adds to the app's tables. */
export interface ExtensionTexts {
  /** Error text by refusal reason (`details.reason`). */
  errors?: Readonly<Record<string, string>>;
  /** Why a capability is off, by its `reason`. */
  capabilityReasons?: Readonly<Record<string, string>>;
  /** Why AI is paused, by pause reason. `until` is when it resumes, when known. */
  aiPauseReasons?: Readonly<
    Record<string, (until: Date | null) => { title: string; body: string }>
  >;
  /**
   * Notification text by kind. Null leaves the notification out. `context` says whether to show
   * content (senders, subjects) and the time the text is for.
   */
  notifications?: Readonly<
    Record<string, (data: unknown, context: NotificationTextContext) => NotificationText | null>
  >;
  /** Words for mailboxes the viewer does not own, in place of the app's own. */
  mailboxes?: MailboxTexts;
  /** Words for the avatar lookup endpoint on Settings → Privacy, in place of the app's own. */
  avatarLookup?: AvatarLookupTexts;
}

/**
 * Words for the endpoint public avatar lookups can go through (`AvatarsCapability.lookupUpstream`)
 * on Settings → Privacy. Shown only when the server reports one. The last extension that sets one
 * wins.
 */
export interface AvatarLookupTexts {
  /**
   * Who asks Gravatar and sender websites when lookups go through the endpoint, as the start of
   * a sentence. The app's own: "The lookup service at {host}".
   */
  name?: string;
  /** The label of the choice under "Where lookups go". The app's own: "Through {host}". */
  choice?: string;
  /** The line under "Where lookups go" while the choice is on, in place of the app's own. */
  description?: string;
}

/** Words for mailboxes the viewer does not own. The last extension that sets one wins. */
export interface MailboxTexts {
  /**
   * The label of the people icon after a workspace-owned mailbox's name in the sidebar. The
   * app's own: "Workspace mailbox".
   */
  workspaceOwned?: string;
  /**
   * The line under a mailbox someone else owns on Settings → Accounts. `owner`: their name.
   * The app's own: "Owned by {owner}". One that throws is logged and the app's own is shown.
   */
  ownedBy?: (owner: string) => string;
  /**
   * The label of the account menu item on Settings → Accounts that opens the account's details
   * dialog. The app's own: "Name and color…".
   */
  detailsItem?: string;
}
