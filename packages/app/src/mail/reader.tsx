// SPDX-License-Identifier: AGPL-3.0-only

import { inviteCardShown, type TriageContext } from '@cophrase/client';
import {
  defaultUserSetting,
  IMAGE_PROXY_PATH,
  type CalendarInvite,
  type MailView,
  type Message,
  type ThreadSummary,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import {
  AttachmentChip,
  bodyColors,
  BodyLookToggle,
  Button,
  InlineNotice,
  Kbd,
  MailboxDot,
  Notice,
  MessageBodyFrame,
  MessageItem,
  ReaderPane,
  ReplyBarField,
  Skeleton,
  ThreadChip,
  ThreadHeading,
  toast,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useTheme,
  type BodyDocumentOptions,
  type BodyLookState,
  type MessageItemProps,
  type ReaderLayout,
} from '@cophrase/ui';
import {
  IconAlertTriangle,
  IconArrowBackUpDouble,
  IconArrowForwardUp,
  IconPhotoOff,
} from '@tabler/icons-react';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAvatarImage, useHasBrand } from '../avatars/avatars.tsx';
import { SenderAvatarMenu } from '../avatars/sender-menu.tsx';
import { useCalendarAvailable, useMessageInvites } from '../calendar/beside-mail.ts';
import { useShortcutHint } from '../keyboard/engine.ts';
import { useUserSetting } from '../settings.ts';
import { ThreadContextChip } from './context-chip.tsx';
import { InviteCard } from './invite-card.tsx';
import { useScheduleMeeting } from './schedule-meeting.tsx';
import {
  displayName,
  fileSize,
  keyCaps,
  longTime,
  messageTime,
  recipientsLabel,
} from './format.ts';
import { useLabels, useMessageBody, useThreadDetail, type MailboxEntry } from './hooks.ts';
import { apiForMessage, existingMailStore, mailStore } from './store.ts';
import { useWorkspaceLost } from '../workspace/lost.ts';
import {
  onLoadImagesRequested,
  SenderControls,
  setSenderPreference,
} from '../senders/sender-controls.tsx';
import { ReaderActions } from './reader-actions.tsx';
import { markThreadRead } from './triage.tsx';
import { InlineComposer } from '../compose/host.tsx';
import { openReply, useComposers } from '../compose/store.ts';
import { ThreadAi } from '../ai/thread-ai.tsx';
import { useCapabilities } from '../data.ts';
import { isImageProxyOrigin } from '@cophrase/sanitize/frame';
import { userMessage } from '../errors.ts';
import { useFrameHtml } from './frame-blobs.ts';
import { orderTimeline, type TimelineExtra } from './timeline-order.ts';
import { useReaderAdditions } from '../extension/use.tsx';

/**
 * Saves an attachment under its own name. Blob routes are cross-origin to the page (another
 * origin in a browser, `cophrase://mail` on desktop, where the main process blocks navigating
 * the window to it), so the file is fetched and saved from a same-origin object URL.
 */
export async function saveAttachment(url: string, filename: string): Promise<void> {
  const response = await fetch(url, { credentials: 'include' });
  if (!response.ok) throw new Error(`The server answered ${response.status}`);
  const objectUrl = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 30_000);
}

/**
 * Where allowed remote images load from when the server proxies them (`imageProxy`
 * capability): the server's own origin, so the frame does not allow every `https:` host.
 */
function useImageProxyOrigin(): string | undefined {
  const proxied = useCapabilities().data?.capabilities.imageProxy !== undefined;
  const store = mailStore();
  return useMemo(() => {
    if (!proxied) return undefined;
    try {
      // A plain-http server on a LAN address is not a valid proxy origin for the frame: the
      // frame then allows `https:` as in the desktop app (the proxied URLs still load from the
      // server's origin, which is among the image sources). The desktop loads proxied images
      // through its own scheme (`cophrase:`), which is then the proxy's "origin".
      const url = new URL(store.blobUrl(IMAGE_PROXY_PATH));
      const origin =
        url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : url.protocol;
      return isImageProxyOrigin(origin) ? origin : undefined;
    } catch {
      return undefined;
    }
  }, [proxied, store]);
}

function useBodyOptions(allowRemoteImages: boolean): BodyDocumentOptions {
  const { theme } = useTheme();
  const imageSources = mailStore().imageSources;
  const imageProxyOrigin = useImageProxyOrigin();
  const colors = useMemo(() => bodyColors(theme), [theme]);
  return useMemo(
    () => ({
      colors,
      imageSources,
      allowRemoteImages,
      ...(imageProxyOrigin ? { imageProxyOrigin } : {}),
    }),
    [colors, imageSources, allowRemoteImages, imageProxyOrigin],
  );
}

function MessageBody({
  message,
  invite,
  original,
  onLookChange,
}: {
  message: Message;
  invite?: CalendarInvite | undefined;
  /** Show the original look instead of the dark rendering. */
  original: boolean;
  onLookChange: (state: BodyLookState) => void;
}) {
  const [allowImages, setAllowImages] = useState(false);
  useEffect(() => onLoadImagesRequested(() => setAllowImages(true)), []);
  const sender = message.from?.email.toLowerCase();
  const body = useMessageBody(
    message.id,
    allowImages ? 'allow' : 'block',
    message.bodyState === 'available',
  );
  // Keep the blocked rendering on screen while the allowed one loads.
  const blocked = useMessageBody(
    message.id,
    'block',
    allowImages && message.bodyState === 'available',
  );
  const data = body.data ?? (allowImages ? blocked.data : undefined);
  // The server also allows them for senders the user allowed.
  const options = useBodyOptions(allowImages || data?.remoteImagesAllowed === true);
  const { mode } = useTheme();
  const store = mailStore();
  const html = useFrameHtml(data?.html);
  const attachments = message.attachments.filter((a) => !a.inline);

  return (
    <div className="flex flex-col gap-3">
      {invite && inviteCardShown(invite) ? <InviteCard invite={invite} /> : null}
      {data && data.remoteImages > 0 && !allowImages ? (
        <InlineNotice
          data-testid="remote-images-notice"
          icon={<IconPhotoOff stroke={1.75} />}
          className="min-h-8 py-1 text-xs"
          action={
            <div className="flex shrink-0 gap-0.5">
              <Button size="xs" variant="ghost" onClick={() => setAllowImages(true)}>
                Load images
              </Button>
              {sender ? (
                <Button
                  size="xs"
                  variant="ghost"
                  data-testid="always-load-images"
                  onClick={() => {
                    setAllowImages(true);
                    void setSenderPreference(
                      { type: 'address', value: sender },
                      { remoteImages: 'allow' },
                      apiForMessage(message.id),
                    );
                  }}
                >
                  Always from this sender
                </Button>
              ) : null}
            </div>
          }
        >
          {/* The sanitizer rewrites http: images to https:, and the frame allows only https:. */}
          <span
            className="block truncate"
            title="Remote images are hidden to protect your privacy. They load over HTTPS only."
          >
            {data.remoteImages === 1
              ? '1 remote image hidden'
              : `${data.remoteImages} remote images hidden`}
            <span className="text-fg-tertiary"> for privacy</span>
          </span>
        </InlineNotice>
      ) : null}
      {message.bodyState !== 'available' ? (
        <p className="text-sm text-fg-tertiary">{message.snippet}</p>
      ) : body.isError && !data ? (
        <InlineNotice
          icon={<IconAlertTriangle stroke={1.75} />}
          action={
            <Button size="sm" variant="ghost" onClick={() => void body.refetch()}>
              Retry
            </Button>
          }
        >
          Couldn’t load this message.
        </InlineNotice>
      ) : !data ? (
        <div aria-hidden className="flex flex-col gap-2 py-1">
          <Skeleton className="h-3 w-4/5" />
          <Skeleton className="h-3 w-3/5" />
          <Skeleton className="h-3 w-2/3" />
        </div>
      ) : html ? (
        <MessageBodyFrame
          html={html}
          title={`Message from ${displayName(message.from)}`}
          options={options}
          scheme={mode}
          original={original}
          onLookChange={onLookChange}
        />
      ) : (
        <div className="text-sm leading-relaxed whitespace-pre-wrap text-fg">{data.text ?? ''}</div>
      )}
      {attachments.length > 0 ? (
        <div className="flex flex-wrap gap-2 pt-1" data-testid="attachments">
          {attachments.map((attachment) => (
            <AttachmentChip
              key={attachment.id}
              href={store.blobUrl(store.mail.blobs.attachment(attachment.id))}
              download={attachment.filename}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                saveAttachment(event.currentTarget.href, attachment.filename).catch(
                  (error: unknown) =>
                    toast.error(`Couldn’t download ${attachment.filename}`, {
                      description: userMessage(error),
                    }),
                );
              }}
              filename={attachment.filename}
              mimeType={attachment.mimeType}
              size={fileSize(attachment.size)}
              aria-label={`Download ${attachment.filename}`}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** A message card with its sender's picture, and the sender menu on the expanded avatar. */
function SenderMessageItem({ message, ...props }: MessageItemProps & { message: Message }) {
  const email = message.from?.email ?? '';
  const system = mailStore().systemLabels();
  // A logo may show when the From authenticated and the message isn't Spam.
  const brandAllowed =
    message.fromAuthenticated === true &&
    !message.labelIds.some((id) => system.systemOf(id) === 'spam');
  const image = useAvatarImage(email, { brandAllowed });
  const brand = useHasBrand(email) && brandAllowed;
  return (
    <MessageItem
      {...props}
      avatarImage={image}
      avatarMenu={(avatar) => (
        <SenderAvatarMenu email={email} name={message.from?.name ?? ''} brand={brand}>
          {avatar}
        </SenderAvatarMenu>
      )}
    />
  );
}

function toggled<T>(set: ReadonlySet<T>, value: T): ReadonlySet<T> {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

function MessageList({
  messages,
  myAddresses,
  invites,
  extras = [],
  ring,
}: {
  /** The mailbox ring on every sender avatar (opened from a unified view). */
  ring?: MessageItemProps['avatarRing'];
  messages: Message[];
  myAddresses: ReadonlySet<string>;
  /** Invitations read from these messages, by message. */
  invites: ReadonlyMap<Id<'msg'>, CalendarInvite>;
  /** Entries placed between messages by time (what extensions add to the thread). */
  extras?: readonly TimelineExtra[];
}) {
  const [expanded, setExpanded] = useState<Set<string>>(
    () =>
      new Set(messages.filter((m, i) => i === messages.length - 1 || m.unread).map((m) => m.id)),
  );
  const [showAll, setShowAll] = useState(messages.length <= 4);
  // Per message, client state only: which bodies can switch between dark and their original
  // look, and which the reader switched to the original.
  const [canShowDark, setCanShowDark] = useState<ReadonlySet<string>>(() => new Set());
  const [original, setOriginal] = useState<ReadonlySet<string>>(() => new Set());
  const lookChanged = (id: string) => (state: BodyLookState) =>
    setCanShowDark((current) =>
      current.has(id) === state.canShowDark ? current : toggled(current, id),
    );
  const toggle = (id: string) => {
    // A collapsed message has no body, so no dark/original switch until it renders again.
    if (expanded.has(id))
      setCanShowDark((current) => (current.has(id) ? toggled(current, id) : current));
    setExpanded((current) => toggled(current, id) as Set<string>);
  };
  const now = new Date();

  const render = (message: Message) => (
    <SenderMessageItem
      key={message.id}
      message={message}
      avatarRing={ring}
      data-testid="message"
      data-message={message.id}
      fromName={message.from?.name ?? ''}
      fromEmail={message.from?.email ?? ''}
      recipients={recipientsLabel(message.to, message.cc, myAddresses)}
      details={
        <>
          <span className="text-fg-tertiary">From</span>
          <span className="truncate">
            {message.from ? `${displayName(message.from)} <${message.from.email}>` : ''}
          </span>
          <span className="text-fg-tertiary">To</span>
          <span className="truncate">{message.to.map((a) => a.email).join(', ')}</span>
          {message.cc.length ? (
            <>
              <span className="text-fg-tertiary">Cc</span>
              <span className="truncate">{message.cc.map((a) => a.email).join(', ')}</span>
            </>
          ) : null}
          <span className="text-fg-tertiary">Date</span>
          <span>{longTime(message.internalDate)}</span>
        </>
      }
      time={messageTime(message.internalDate, now)}
      timeISO={message.internalDate}
      timeTitle={longTime(message.internalDate)}
      snippet={message.snippet}
      unread={message.unread}
      // The server leaves out the provider copies of CoPhrase's own drafts, so a draft here was
      // made in another mail app (or not adopted yet): it says Draft, never looking sent.
      draft={message.draft}
      expanded={expanded.has(message.id)}
      onToggle={() => toggle(message.id)}
      headerAccessory={
        expanded.has(message.id) && canShowDark.has(message.id) ? (
          <BodyLookToggle
            original={original.has(message.id)}
            onClick={() => setOriginal((current) => toggled(current, message.id))}
          />
        ) : null
      }
    >
      {expanded.has(message.id) ? (
        <MessageBody
          message={message}
          invite={invites.get(message.id)}
          original={original.has(message.id)}
          onLookChange={lookChanged(message.id)}
        />
      ) : null}
    </SenderMessageItem>
  );

  const timeline = orderTimeline(messages, extras, !showAll);
  const renderItem = (item: (typeof timeline.before)[number]): React.ReactNode =>
    item.kind === 'message' ? (
      render(item.message)
    ) : (
      <div key={item.extra.key}>{item.extra.node}</div>
    );
  if (timeline.hidden === 0)
    return <div className="flex flex-col gap-message">{timeline.before.map(renderItem)}</div>;
  const hidden = timeline.hidden;
  return (
    <div className="flex flex-col gap-message">
      {timeline.before.map(renderItem)}
      <div className="flex items-center gap-3 px-1">
        <span aria-hidden className="h-px flex-1 bg-border" />
        <button
          type="button"
          data-testid="older-messages"
          onClick={() => setShowAll(true)}
          className="rounded-full px-2.5 py-0.5 text-xs text-fg-tertiary outline-none hover:bg-hover hover:text-fg-secondary focus-visible:ring-2 focus-visible:ring-ring"
        >
          {hidden} older messages
        </button>
        <span aria-hidden className="h-px flex-1 bg-border" />
      </div>
      {timeline.after.map(renderItem)}
    </div>
  );
}

const NO_MESSAGES: readonly Message[] = [];
const NO_EXTRAS: readonly TimelineExtra[] = [];

/** In place of a thread whose mailbox is gone (its workspace was lost). */
function MailboxGone() {
  return (
    <Notice
      data-testid="access-removed"
      data-kind="mailbox"
      title="You no longer have access to this mailbox"
    >
      Its mail and drafts were removed from CoPhrase.{' '}
      <Link
        to="/mail/$view"
        params={{ view: 'inbox' }}
        className="font-medium text-accent-text underline-offset-2 hover:underline"
      >
        Back to your inbox
      </Link>
    </Notice>
  );
}
const COMPOSE_DEFAULTS = defaultUserSetting('compose');

/** How long a thread previewed in split view stays open before it is marked read. */
export const PREVIEW_READ_DELAY_MS = 1000;

/**
 * Marks the open thread read: at once in full view, after `delay` in split view (moving through
 * the list with J/K only previews). Quiet, with no toast or undo entry, as opening mail is.
 */
function useMarkReadWhenRead(thread: ThreadSummary | undefined, delay: number) {
  const id = thread?.id;
  const unread = (thread?.unreadCount ?? 0) > 0;
  useEffect(() => {
    if (!id || !unread) return;
    const timer = setTimeout(() => markThreadRead(id), delay);
    return () => clearTimeout(timer);
  }, [id, unread, delay]);
}

/**
 * Scrolls the inline reply into view once it renders (it loads on demand, so its height arrives
 * after it opens): the whole card, editor and Send included.
 */
function useRevealWhenOpened(open: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!open || !el) return;
    let done = false;
    const reveal = () => {
      if (done || el.offsetHeight === 0) return;
      done = true;
      el.scrollIntoView({ block: 'nearest' });
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(el);
    reveal();
    return () => observer.disconnect();
  }, [open]);
  return ref;
}

/** The reply bar under a thread: opens the inline reply. */
function ThreadReplyBar({
  messages,
  myAddresses,
  onReply,
}: {
  messages: readonly Message[];
  myAddresses: ReadonlySet<string>;
  onReply: (kind: 'reply' | 'reply_all' | 'forward') => void;
}) {
  const defaultReply = useUserSetting('compose', COMPOSE_DEFAULTS).value.defaultReply;
  const hint = useShortcutHint('thread.reply');
  const allHint = useShortcutHint('thread.reply_all');
  const forwardHint = useShortcutHint('thread.forward');
  // Reply to the last person who wrote who isn't me (else the last message's sender).
  const other = [...messages]
    .reverse()
    .find((m) => m.from && !myAddresses.has(m.from.email.toLowerCase()));
  const to = other?.from ?? messages.at(-1)?.from;
  const all = defaultReply === 'reply_all';
  const prompt = to ? `${all ? 'Reply all' : 'Reply'} to ${displayName(to)}` : 'Reply';
  const secondary = (
    label: string,
    kind: 'reply_all' | 'forward',
    icon: React.ReactNode,
    keyHint: string | undefined,
  ) => (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            aria-label={label}
            data-testid={`reply-bar-${kind}`}
            className="size-10 rounded-xl text-fg-tertiary hover:bg-hover hover:text-fg"
            onClick={() => onReply(kind)}
          />
        }
      >
        {icon}
      </TooltipTrigger>
      <TooltipContent>
        {label}
        {keyHint ? <Kbd>{keyHint}</Kbd> : null}
      </TooltipContent>
    </Tooltip>
  );
  return (
    <ReplyBarField
      data-testid="reply-bar"
      prompt={prompt}
      hint={keyCaps(hint)}
      onReply={() => onReply(all ? 'reply_all' : 'reply')}
      secondary={
        <>
          {all
            ? null
            : secondary(
                'Reply all',
                'reply_all',
                <IconArrowBackUpDouble stroke={1.75} />,
                keyCaps(allHint),
              )}
          {secondary(
            'Forward',
            'forward',
            <IconArrowForwardUp stroke={1.75} />,
            keyCaps(forwardHint),
          )}
        </>
      }
    />
  );
}

export interface ThreadViewProps {
  threadId: Id<'thr'>;
  /** The row from the list, when loaded (kept live by the feed). */
  summary: ThreadSummary | undefined;
  mailbox: (id: string) => MailboxEntry | undefined;
  myAddresses: ReadonlySet<string>;
  /** Full view (in place of the list) or split view (beside it). */
  layout: ReaderLayout;
  onClose: () => void;
  closeLabel?: string | undefined;
  onPrevious?: (() => void) | undefined;
  onNext?: (() => void) | undefined;
  /** In split view: expand to full view. */
  onExpand?: (() => void) | undefined;
  /** The list the reader is over, for its triage actions. */
  view?: MailView | undefined;
  /** Ring sender avatars in the mailbox color (opened from a unified view). */
  showMailbox?: boolean;
}

/** The open thread: title and labels, message cards, and the reply bar. */
/**
 * The open thread's workspace, remembered from when it was first known and held in the registry
 * while the reader shows it: the list's cap may drop it, and once its workspace goes nothing
 * else knows it (a guess would name the home).
 */
function useOpenThreadWorkspace(threadId: string): string | undefined {
  const workspaces = existingMailStore()?.workspaces;
  const now = workspaces?.ofThread(threadId);
  const [known, setKnown] = useState<{ threadId: string; organizationId: Id<'org'> }>();
  if (now && known?.threadId !== threadId) setKnown({ threadId, organizationId: now });
  const owner = known?.threadId === threadId ? known.organizationId : now;
  useEffect(() => {
    if (!workspaces || !owner) return;
    return workspaces.registry.holdThread(threadId, owner);
  }, [workspaces, threadId, owner]);
  return owner;
}

export function ThreadView({
  threadId,
  summary,
  mailbox,
  myAddresses,
  layout,
  onClose,
  closeLabel,
  onPrevious,
  onNext,
  onExpand,
  view,
  showMailbox = false,
}: ThreadViewProps) {
  const detail = useThreadDetail(threadId);
  const store = mailStore();
  // The live row (pending changes applied) while it is loaded, else the fetched one.
  const thread =
    summary ??
    store.threads.get(threadId) ??
    (detail.data ? store.outbox.apply(detail.data.thread) : undefined);
  const triageContext = (): TriageContext => ({
    threadIds: [threadId],
    fromSelection: false,
    source: 'pointer',
    scope: 'reader',
    openThreadId: threadId,
    view,
  });
  useMarkReadWhenRead(
    thread?.id === threadId ? thread : undefined,
    layout === 'split' ? PREVIEW_READ_DELAY_MS : 0,
  );

  // Keep the summary loaded and live while the thread is open, even if its row scrolls away.
  // Retained once per opened thread; later revisions arrive through the feed.
  const hasThread = thread?.id === threadId;
  const latest = useRef(thread);
  latest.current = thread;
  useEffect(() => {
    if (!hasThread || !latest.current) return;
    return store.threads.retain(latest.current);
  }, [store, threadId, hasThread]);

  // A new message (revision bump) refreshes the detail.
  const revision = summary?.revision;
  const refetch = detail.refetch;
  const loadedRevision = detail.data?.thread.revision;
  useEffect(() => {
    if (revision !== undefined && loadedRevision !== undefined && revision > loadedRevision)
      void refetch();
  }, [revision, loadedRevision, refetch]);

  const box = thread ? mailbox(thread.mailboxId) : undefined;
  const labels = useLabels();
  const threadLabels = useMemo(() => {
    if (!thread) return [];
    const ids = new Set<string>(thread.labelIds);
    return labels.filter((l) => ids.has(l.id) && l.type === 'user');
  }, [labels, thread]);
  const calendarAvailable = useCalendarAvailable();
  const invites = useMessageInvites(calendarAvailable);
  const loaded = detail.data && detail.data.thread.id === threadId ? detail.data : undefined;
  const meeting = useScheduleMeeting({
    subject: thread?.subject ?? '',
    messages: loaded?.messages ?? NO_MESSAGES,
    myAddresses,
  });
  const reply = (kind: 'reply' | 'reply_all' | 'forward') =>
    void openReply(kind, threadId, { inline: true });
  // The reply bar gives way to the inline reply while one is open.
  const replying = useComposers().some((c) => c.mode === 'inline' && c.threadId === threadId);
  const replyRef = useRevealWhenOpened(replying);
  // Its mailbox, remembered: once access goes the summary and the session lose it, and an
  // extension may still need to know which mailbox the open thread was in.
  const [mailboxOf, setMailboxOf] = useState<{ threadId: string; mailboxId: Id<'mbx'> }>();
  if (thread?.mailboxId && mailboxOf?.mailboxId !== thread.mailboxId)
    setMailboxOf({ threadId, mailboxId: thread.mailboxId });
  const openMailboxId = mailboxOf?.threadId === threadId ? mailboxOf.mailboxId : undefined;
  // What extensions add to this thread: a header, a footer, timeline entries, a body in place of
  // the messages or of the whole thread, a Done of their own. Called on every render, like the
  // hooks around it.
  const additions = useReaderAdditions({
    threadId,
    mailboxId: openMailboxId,
    mailboxOwnerId: box?.mailbox.ownerUserId,
  });
  const extras = additions.timeline ?? NO_EXTRAS;
  // Its whole workspace went (removed, left or deleted) while it was open, its mailbox with it:
  // say so, not "couldn't open". Else an extension may show the thread is gone.
  const workspaceGone = useWorkspaceLost(useOpenThreadWorkspace(threadId));
  const gone = workspaceGone ? <MailboxGone /> : (additions.replaceThread ?? null);
  const revoked = gone !== null;
  const closeHint = useShortcutHint('thread.close');
  const previousHint = useShortcutHint('list.previous');
  const nextHint = useShortcutHint('list.next');
  const expandHint = useShortcutHint('mail.expand_reader');

  return (
    <ReaderPane
      label={(!revoked && thread?.subject) || 'Thread'}
      layout={layout}
      onClose={onClose}
      closeLabel={closeLabel}
      onPrevious={onPrevious}
      onNext={onNext}
      onExpand={onExpand}
      hints={{
        close: keyCaps(closeHint),
        previous: keyCaps(previousHint),
        next: keyCaps(nextHint),
        expand: keyCaps(expandHint),
      }}
      actions={
        thread && !revoked ? (
          <ReaderActions
            thread={thread}
            context={triageContext}
            view={view}
            onReply={reply}
            onScheduleMeeting={
              calendarAvailable && meeting.available && loaded ? meeting.open : undefined
            }
            onDone={additions.onDone}
          />
        ) : null
      }
      footer={
        loaded && !replying && !revoked ? (
          <ThreadReplyBar messages={loaded.messages} myAddresses={myAddresses} onReply={reply} />
        ) : null
      }
    >
      {revoked ? null : thread ? (
        <ThreadHeading
          subject={thread.subject}
          starred={thread.starred}
          meta={
            <>
              {box ? (
                <ThreadChip>
                  <MailboxDot color={box.color} />
                  <span className="truncate">{box.name}</span>
                </ThreadChip>
              ) : null}
              {threadLabels.map((label) => (
                <ThreadChip key={label.id} data-testid="thread-label">
                  <span className="truncate">{label.name}</span>
                </ThreadChip>
              ))}
              {thread.messageCount > 1 ? (
                <span className="px-1 text-fg-tertiary tabular-nums">
                  {thread.messageCount} messages
                </span>
              ) : null}
              <ThreadContextChip threadId={threadId} />
            </>
          }
        />
      ) : (
        <div className="pt-8 pb-5">
          <Skeleton className="h-6 w-2/3" />
        </div>
      )}
      {thread && !revoked ? additions.header : null}
      {revoked ? (
        gone
      ) : thread && additions.replaceBody != null ? (
        additions.replaceBody
      ) : detail.isError && !detail.data ? (
        <InlineNotice
          icon={<IconAlertTriangle stroke={1.75} />}
          action={
            <Button size="sm" variant="ghost" onClick={() => void detail.refetch()}>
              Retry
            </Button>
          }
        >
          Couldn’t open this thread.
        </InlineNotice>
      ) : loaded ? (
        <>
          <ThreadAi threadId={threadId} messages={loaded.messages} />
          <SenderControls
            key={threadId}
            threadId={threadId}
            messages={loaded.messages}
            myAddresses={myAddresses}
            {...(box ? { mailbox: box.mailbox } : {})}
          />
          <div data-testid="thread-messages">
            <MessageList
              key={threadId}
              messages={loaded.messages}
              myAddresses={myAddresses}
              invites={invites}
              extras={extras}
              ring={showMailbox && box ? { color: box.color } : undefined}
            />
          </div>
          {additions.footer}
          <div className="mt-3" ref={replyRef}>
            <InlineComposer threadId={threadId} />
          </div>
          {meeting.editor}
        </>
      ) : (
        <div aria-hidden className="flex flex-col gap-3 pt-2">
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-3 w-4/5" />
          <Skeleton className="h-3 w-3/5" />
        </div>
      )}
    </ReaderPane>
  );
}
