// SPDX-License-Identifier: AGPL-3.0-only

// The composer: From, recipients with autocomplete, subject, the rich-text editor, attachments
// and pasted images through chunked uploads, the signature, the quoted original (read-only in
// the sandboxed frame), and send, send later and remind-if-no-reply. Keyboard: the `compose`
// scope's ⌘/Ctrl chords; Esc closes and saves.
import {
  attachmentFor,
  attachmentLimitError,
  classifyTarget,
  FAILURE_TEXT,
  fillTemplateDoc,
  fillTemplateText,
  formatBytes,
  formatSnoozeTime,
  fromGroups,
  localTimeZone,
  reminderPresets,
  resolveCidImages,
  sendLaterPresets,
  templateValuesFor,
  uploadBlob,
  UploadError,
} from '@cophrase/client';
import {
  ComposeAddress,
  DraftQuote,
  INLINE_IMAGE_TYPES,
  defaultUserSetting,
  type DraftAttachment,
  type SendAsAlias,
  type ShortcutActionId,
  type Signature,
  type Template,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import {
  Button,
  docImageBlobIds,
  InlineNotice,
  Kbd,
  bodyColors,
  MessageBodyFrame,
  toast,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  unresolvedVariables,
  useTheme,
  AiMark,
  type BodyDocumentOptions,
  type JSONContent,
} from '@cophrase/ui';
import {
  AttachmentTile,
  COMPOSER_RECIPIENT_ROW,
  ComposerEditor,
  ComposerField,
  ComposerQuote,
  ComposerSurface,
  RecipientField,
  type ComposerEditorHandle,
  type Recipient,
  type RecipientSuggestion,
} from '@cophrase/ui/composer';
import {
  IconAlertTriangle,
  IconBell,
  IconClockHour4,
  IconPaperclip,
  IconSend,
  IconTemplate,
  IconTextSize,
  IconTrash,
  IconX,
} from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useLiveQuery } from '@tanstack/react-db';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { RewriteMenu } from '../ai/rewrite-menu.tsx';
import { RecipientAvatar } from '../avatars/avatars.tsx';
import { suggestContactsAcross } from './contacts.ts';
import { useWorkspaceMode, useWorkspaceSummaries } from '../workspace/set.ts';
import {
  engine,
  useShortcutAction,
  useShortcutHint,
  useShortcutScope,
} from '../keyboard/engine.ts';
import { allowChanges } from '../mail/allow-changes.ts';
import { useMailboxes } from '../mail/hooks.ts';
import { useFrameHtml } from '../mail/frame-blobs.ts';
import { mailStore } from '../mail/store.ts';
import { accountsLink } from '../workspace/settings-links.ts';
import { useUserSetting } from '../settings.ts';
import { userMessage } from '../errors.ts';
import { useComposerAdditions } from '../extension/use.tsx';
import { extensionSendOptions, primaryButton, sendAllowed } from './composer-additions.ts';
import { CustomTimeDialog, ListPicker, type PickerOption } from './pickers.tsx';
import { scheduledNote, useScheduledSend } from './scheduled.ts';
import {
  closeComposer,
  composeCollections,
  composers,
  discardComposer,
  draftReminder,
  draftApi,
  draftWorkspace,
  minimizeComposer,
  moveComposerToWorkspace,
  notSentToast,
  ownedBlobUrl,
  rememberFrom,
  sendComposer,
  setComposerMode,
  setDraftReminder,
  type ComposerEntry,
} from './store.ts';

const GENERAL_DEFAULTS = defaultUserSetting('general');

type Picker = 'template' | 'from' | 'signature' | 'send_later' | 'remind' | null;
type CustomTime = 'send_later' | 'remind' | null;

interface Upload {
  id: string;
  filename: string;
  size: number;
  mimeType: string;
  progress: number;
  error?: string;
  retry?: () => void;
}

const validAddress = (recipient: Recipient) => ComposeAddress.safeParse(recipient).success;

function toCompose(list: readonly Recipient[]): ComposeAddress[] {
  return list.map((r) =>
    r.name ? { email: r.email.trim(), name: r.name } : { email: r.email.trim() },
  );
}

function useBodyOptions(): BodyDocumentOptions {
  const { theme } = useTheme();
  const imageSources = mailStore().imageSources;
  return useMemo(
    () => ({ colors: bodyColors(theme), imageSources, allowRemoteImages: false }),
    [theme, imageSources],
  );
}

/** Recipient pictures from the avatar map (and, for a committed chip, the server once). */
function renderRecipientAvatar(recipient: Recipient, place: 'chip' | 'suggestion') {
  return <RecipientAvatar email={recipient.email} name={recipient.name} place={place} />;
}

function aliasLabel(alias: SendAsAlias): string {
  const name = alias.displayName ? `${alias.displayName} <${alias.address}>` : alias.address;
  return alias.verified ? name : `${name} (unverified)`;
}

function storedToDraft(list: Template['attachments']): DraftAttachment[] {
  return list.map((a) => ({
    blobId: a.blobId,
    filename: a.filename,
    mimeType: a.mimeType,
    size: a.size,
    inline: a.inline,
    contentId: a.contentId,
  }));
}

const REFUSALS: Record<string, string> = {
  too_large: 'too large',
  invalid_header: 'an address or the subject isn’t valid',
  missing_blob: 'an attachment is missing',
};

/** A provider refusal code as words (codes are safe to show as they are). */
function refusalText(code: string): string {
  return REFUSALS[code] ?? code.replaceAll('_', ' ');
}

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select,textarea,[contenteditable="true"],[tabindex]:not([tabindex="-1"])';

/** Keeps Tab inside the full-screen composer. */
function trapFocus(event: React.KeyboardEvent, root: HTMLElement | null) {
  if (!root) return;
  const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) => el.offsetParent !== null || el === document.activeElement,
  );
  const first = items[0];
  const last = items.at(-1);
  if (!first || !last) return;
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

/** A compose-scope action for this composer while it is the active one. */
function useComposeAction(
  actionId: ShortcutActionId,
  run: () => void,
  active: () => boolean,
  when = true,
) {
  useShortcutAction(actionId, run, { when, enabled: active, allowInOverlay: true });
}

function ShortcutButton({
  label,
  actionId,
  onClick,
  children,
  testId,
}: {
  label: string;
  actionId: ShortcutActionId;
  onClick: () => void;
  children: React.ReactNode;
  testId?: string;
}) {
  const hint = useShortcutHint(actionId);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            data-testid={testId}
            onClick={onClick}
            className="text-fg-tertiary hover:bg-hover hover:text-fg"
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side="top">
        {label}
        {hint ? <span className="ms-1 text-fg-faint">{hint.label}</span> : null}
      </TooltipContent>
    </Tooltip>
  );
}

/** Whether the full formatting toolbar stays shown (else it floats over selected text), per device. */
const FORMATTING_KEY = 'cophrase.compose.formatting';
const formattingListeners = new Set<() => void>();

function readFormattingPinned(): boolean {
  try {
    return globalThis.localStorage?.getItem(FORMATTING_KEY) === 'shown';
  } catch {
    return false;
  }
}

function useFormattingPinned(): [boolean, (pinned: boolean) => void] {
  const pinned = useSyncExternalStore((listener) => {
    formattingListeners.add(listener);
    return () => formattingListeners.delete(listener);
  }, readFormattingPinned);
  const set = useCallback((next: boolean) => {
    try {
      if (next) globalThis.localStorage?.setItem(FORMATTING_KEY, 'shown');
      else globalThis.localStorage?.removeItem(FORMATTING_KEY);
    } catch {
      // Storage blocked: the choice lasts until reload.
    }
    for (const listener of formattingListeners) listener();
  }, []);
  return [pinned, set];
}

/** Recipients shown per field on the summary line before "+N". */
const SUMMARY_CHIPS = 3;

/** To, Cc and Bcc on one line once focus has left them; clicking it opens the fields again. */
function RecipientSummary({
  groups,
  onOpen,
  trailing,
}: {
  groups: readonly { label: string; list: readonly Recipient[] }[];
  onOpen: () => void;
  trailing: React.ReactNode;
}) {
  return (
    <div
      data-testid="composer-recipients-summary"
      className="group/field flex min-h-8 items-center gap-2 px-4 text-ui"
    >
      <button
        type="button"
        aria-label="Edit recipients"
        onClick={onOpen}
        className="-mx-1.5 flex min-w-0 flex-1 items-center gap-2 overflow-hidden rounded-md px-1.5 py-1 text-start outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
      >
        {groups.map((group, index) => (
          <span key={group.label} className="flex min-w-0 shrink items-center gap-1.5">
            <span
              className={
                index === 0 ? 'w-14 shrink-0 text-fg-tertiary' : 'shrink-0 text-fg-tertiary'
              }
            >
              {group.label}
            </span>
            {group.list.slice(0, SUMMARY_CHIPS).map((recipient, i) => (
              <span
                key={`${recipient.email}-${i}`}
                data-testid="recipient-chip"
                data-invalid={validAddress(recipient) ? undefined : 'true'}
                title={recipient.email}
                className={
                  validAddress(recipient)
                    ? 'flex min-w-0 items-center gap-1 text-fg'
                    : 'flex min-w-0 items-center gap-1 text-destructive'
                }
              >
                <RecipientAvatar email={recipient.email} name={recipient.name} place="chip" />
                <span className="truncate">
                  {recipient.name || recipient.email}
                  {i < Math.min(group.list.length, SUMMARY_CHIPS) - 1 ? ',' : ''}
                </span>
              </span>
            ))}
            {group.list.length > SUMMARY_CHIPS ? (
              <span className="shrink-0 text-fg-tertiary tabular-nums">
                +{group.list.length - SUMMARY_CHIPS}
              </span>
            ) : null}
          </span>
        ))}
      </button>
      {trailing}
    </div>
  );
}

export function Composer({ entry }: { entry: ComposerEntry }) {
  const { session, key, mode } = entry;
  const state = useSyncExternalStore(
    (listener) => session.subscribe(listener),
    () => session.state,
  );
  const { draft, fields } = state;
  const rootRef = useRef<HTMLElement>(null);
  // What extensions add for this draft; `resend` sends again, confirmed.
  const sendAnyway = useRef<() => void>(() => {});
  const resend = useCallback(() => sendAnyway.current(), []);
  const additions = useComposerAdditions({ draft, session, state, rootRef, resend });
  const readOnly = additions.readOnly === true;
  const otherMailbox = additions.otherMailbox === true;
  const primary = primaryButton({ action: additions.primaryAction, readOnly });
  const editorRef = useRef<ComposerEditorHandle>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const ccRef = useRef<HTMLInputElement>(null);
  const bccRef = useRef<HTMLInputElement>(null);
  const [showCc, setShowCc] = useState(fields.cc.length > 0);
  const [showBcc, setShowBcc] = useState(fields.bcc.length > 0);
  // To, Cc and Bcc fold to one line once focus leaves them; with recipients they start folded.
  const [recipientsOpen, setRecipientsOpen] = useState(
    () => fields.to.length + fields.cc.length + fields.bcc.length === 0,
  );
  const recipientsRef = useRef<HTMLDivElement>(null);
  const [formattingPinned, setFormattingPinned] = useFormattingPinned();
  // An inline reply keeps the thread's subject out of the way until the user asks to edit it.
  const [showSubject, setShowSubject] = useState(mode !== 'inline');
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [picker, setPicker] = useState<Picker>(null);
  const [customTime, setCustomTime] = useState<CustomTime>(null);
  // Kept per draft while the page is open, so reopening the draft keeps it.
  const [remindAt, setRemindAtState] = useState<Date | null>(() =>
    draftReminder(draft.id, draft.remindAt),
  );
  const setRemindAt = (at: Date | null) => {
    setRemindAtState(at);
    setDraftReminder(session.id, at);
  };
  const [quoteExpanded, setQuoteExpanded] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const afterPicker = useRef<(() => void) | null>(null);
  const avatar = renderRecipientAvatar;
  const bodyOptions = useBodyOptions();
  const { mode: colorMode } = useTheme();
  const timeZone = useUserSetting('general', GENERAL_DEFAULTS).value.timeZone ?? localTimeZone();
  const scheduledSend = useScheduledSend();

  const { entries: mailboxes } = useMailboxes();
  // The mailbox on screen: picking another account's address moves the draft there.
  const mailbox = mailboxes.find((e) => e.mailbox.id === fields.mailboxId)?.mailbox;
  const collections = composeCollections();
  const { data: allAliases } = useLiveQuery({
    query: (q) => q.from({ alias: collections.aliases }),
  });
  const { data: allSignatures } = useLiveQuery({
    query: (q) => q.from({ signature: collections.signatures }),
  });
  const { data: allTemplates } = useLiveQuery({
    query: (q) => q.from({ template: collections.templates }),
  });
  // Several workspaces: signatures and templates are the From workspace's.
  const fromWorkspace = mailbox?.organizationId;
  const multi = useWorkspaceMode() === 'multi';
  const inFromWorkspace = <T extends object>(rows: T[]) =>
    multi && fromWorkspace
      ? rows.filter((row) => (row as { organizationId?: string }).organizationId === fromWorkspace)
      : rows;
  const signatures = useMemo(
    () => inFromWorkspace(allSignatures),
    [allSignatures, fromWorkspace, multi],
  );
  const templates = useMemo(
    () => inFromWorkspace(allTemplates),
    [allTemplates, fromWorkspace, multi],
  );
  const workspaceNames = new Map<string, string>(
    useWorkspaceSummaries().map((w) => [w.organization.id, w.organization.name] as const),
  );
  // Every linked account's addresses, grouped by account (From shows with more than one).
  const fromChoices = useMemo(
    () =>
      fromGroups(
        mailboxes.map((e) => e.mailbox),
        allAliases,
      ),
    [mailboxes, allAliases],
  );
  const fromCount = fromChoices.reduce((sum, group) => sum + group.aliases.length, 0);
  const aliases = useMemo(
    () => allAliases.filter((a) => a.mailboxId === fields.mailboxId),
    [allAliases, fields.mailboxId],
  );
  const alias =
    aliases.find((a) => a.id === fields.aliasId) ??
    aliases.find((a) => a.isDefault) ??
    aliases.find((a) => a.isPrimary);
  const signature = signatures.find((s) => s.id === fields.signatureId);

  useShortcutScope('compose');

  // A new draft starts with its identity's default signature.
  const signatureChosen = useRef(draft.signatureId !== null || draft.revision > 1);
  useEffect(() => {
    if (signatureChosen.current || !alias) return;
    signatureChosen.current = true;
    if (alias.defaultSignatureId) session.edit({ signatureId: alias.defaultSignatureId });
  }, [alias, session]);

  // Its own pickers count as inside the composer (they render in a portal).
  const pickerOpen = useRef(false);
  pickerOpen.current = picker !== null || customTime !== null;

  const isActive = useCallback(() => {
    const root = rootRef.current;
    const focused = document.activeElement;
    if (root && focused && root.contains(focused)) return true;
    if (pickerOpen.current) return true;
    // Focus in another composer makes that one active.
    const holder = focused?.closest('[data-composer-key]');
    if (holder) return holder.getAttribute('data-composer-key') === key;
    // Typing elsewhere (search, the palette, a dialog) never sends or discards a draft.
    const target = classifyTarget(focused);
    if (target.text || target.overlay) return false;
    // Focus on the page (list, reader): the newest composer.
    return composers().findLast((c) => c.mode !== 'minimized')?.key === key;
  }, [key]);

  const close = useCallback(() => closeComposer(key), [key]);

  // ---- Uploads -------------------------------------------------------------------------------

  const fieldsRef = useRef(fields);
  fieldsRef.current = fields;
  const uploadsRef = useRef(uploads);
  uploadsRef.current = uploads;

  const upload = useCallback(
    async (file: File, inline: boolean) => {
      const pending = uploadsRef.current.filter((u) => !u.error).map((u) => ({ size: u.size }));
      const limit = attachmentLimitError(
        file.size,
        [...fieldsRef.current.attachments, ...pending],
        mailbox?.capabilities.maxAttachmentBytes,
      );
      if (limit) {
        toast.error(`Couldn’t attach ${file.name || 'the file'}`, { description: limit.message });
        return;
      }
      const id = crypto.randomUUID();
      const filename = file.name || (inline ? 'image' : 'attachment');
      const run = async () => {
        setUploads((list) => [
          ...list.filter((u) => u.id !== id),
          {
            id,
            filename,
            size: file.size,
            mimeType: file.type || 'application/octet-stream',
            progress: 0,
          },
        ]);
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const blob = await uploadBlob(
            draftApi(draft.id),
            { bytes, filename, mimeType: file.type },
            {
              onProgress: (progress) =>
                setUploads((list) => list.map((u) => (u.id === id ? { ...u, progress } : u))),
            },
          );
          setUploads((list) => list.filter((u) => u.id !== id));
          // Blobs are content-addressed: the same bytes again are the same attachment (the
          // server refuses a blob listed twice). A second inline use shows the same image.
          const existing = fieldsRef.current.attachments.find((a) => a.blobId === blob.blobId);
          if (existing) {
            if (inline && existing.inline) {
              editorRef.current?.insertImage({
                src: ownedBlobUrl(existing.blobId, draftWorkspace(draft.id)),
                blobId: existing.blobId,
                alt: existing.filename,
              });
            } else {
              toast(`${existing.filename} is already in this message`, {
                id: `attach-${existing.blobId}`,
              });
            }
            return;
          }
          const attachment = attachmentFor(blob, inline);
          session.edit({ attachments: [...fieldsRef.current.attachments, attachment] });
          if (attachment.inline) {
            editorRef.current?.insertImage({
              src: ownedBlobUrl(attachment.blobId, draftWorkspace(draft.id)),
              blobId: attachment.blobId,
              alt: attachment.filename,
            });
          }
          setUploads((list) => list.filter((u) => u.id !== id));
        } catch (error) {
          const message =
            error instanceof UploadError ? error.message : 'Upload failed. Try again.';
          setUploads((list) =>
            list.map((u) => (u.id === id ? { ...u, error: message, retry: () => void run() } : u)),
          );
        }
      };
      await run();
    },
    [mailbox?.capabilities.maxAttachmentBytes, session],
  );

  const onFiles = useCallback(
    (files: File[]) => {
      for (const file of files) {
        const inline = (INLINE_IMAGE_TYPES as readonly string[]).includes(file.type);
        void upload(file, inline);
      }
    },
    [upload],
  );

  const onDocChange = useCallback(
    (doc: JSONContent) => {
      const used = new Set(docImageBlobIds(doc));
      const current = fieldsRef.current.attachments;
      const kept = current.filter((a) => !a.inline || used.has(a.blobId));
      session.edit(kept.length === current.length ? { doc: doc } : { doc: doc, attachments: kept });
    },
    [session],
  );

  // ---- Quote ---------------------------------------------------------------------------------

  const quoteShown = draft.quote !== null && fields.quoteMode !== 'omitted';
  const quote = useQuery({
    queryKey: ['compose', 'quote', draft.id],
    queryFn: () =>
      draftApi(draft.id).request(DraftQuote, 'GET', `/v1/mail/drafts/${draft.id}/quote`),
    enabled: draft.quote !== null,
    staleTime: Infinity,
  });
  const quoteHtml = useFrameHtml(quote.data?.html);

  const editQuote = () => {
    const data = quote.data;
    if (!data) return;
    const escape = (text: string) =>
      text.replace(
        /[&<>"]/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!,
      );
    const body =
      quoteHtml ??
      (data.text ?? '')
        .split('\n')
        .map((line) => `<p>${escape(line)}</p>`)
        .join('');
    const editor = editorRef.current?.editor;
    editor
      ?.chain()
      .focus('end')
      .insertContent(`<p></p><p>${escape(data.attribution)}</p><blockquote>${body}</blockquote>`)
      .run();
    session.edit({ quoteMode: 'omitted' });
  };

  // ---- Sending -------------------------------------------------------------------------------

  const check = (): string | null => {
    const recipients = [...fields.to, ...fields.cc, ...fields.bcc];
    if (recipients.length === 0) return 'Add at least one recipient.';
    if (recipients.some((r) => !validAddress(r))) return 'Fix the highlighted addresses.';
    if (uploadsRef.current.some((u) => !u.error))
      return 'Wait for attachments to finish uploading.';
    if (uploadsRef.current.some((u) => u.error)) return 'Remove or retry the failed attachments.';
    const doc = editorRef.current?.getDoc() ?? fields.doc;
    const unresolved = unresolvedVariables(doc, fields.subject);
    if (unresolved.length > 0)
      return `Fill in ${unresolved.map((v) => `{{${v}}}`).join(', ')} before sending.`;
    // A draft an extension lets send from a mailbox that isn't in our accounts.
    if (!mailbox) return otherMailbox ? null : 'This draft’s account isn’t available.';
    if (mailbox.status === 'reconnect_required') return 'Reconnect this account to send.';
    if (mailbox.capabilities.smtpLoginRejected) return 'Fix this account’s SMTP login to send.';
    if (mailbox.capabilities.send !== true) return 'This account can’t send yet.';
    return null;
  };

  const send = (sendAt?: Date, confirm = false) => {
    // Read-only by an extension, or an extension's action or disabled button in Send's place.
    if (!sendAllowed(primary)) return;
    let reason = check();
    // A reminder must come after the message goes out (a later scheduled time moves it).
    const goesAt = sendAt ?? new Date();
    if (!reason && remindAt && remindAt.getTime() <= goesAt.getTime())
      reason = 'The reminder must come after the message is sent. Pick a later reminder.';
    if (reason) {
      // One notice at the top says why; no toast repeats it.
      setProblem(reason);
      return;
    }
    setProblem(null);
    let extension: ReturnType<typeof extensionSendOptions>;
    try {
      extension = extensionSendOptions(additions, confirm);
    } catch (error) {
      // An extension's options failed (logged where they merge): not sent, the draft stays open.
      notSentToast(draft.id, userMessage(error));
      return;
    }
    void sendComposer(key, {
      ...(sendAt ? { sendAt, sendAtLabel: formatSnoozeTime(sendAt, new Date(), timeZone) } : {}),
      ...(remindAt ? { remindAt } : {}),
      ...extension,
    });
  };
  sendAnyway.current = () => send(undefined, true);

  // A reason about the account goes stale when the account changes (reconnected, sending allowed).
  const accountState = mailbox
    ? `${mailbox.status}:${mailbox.capabilities.send}:${mailbox.capabilities.smtpLoginRejected}`
    : '';
  useEffect(() => setProblem(null), [accountState]);

  /** Discards after a short Undo window (the toast's Undo brings the composer back). */
  const discard = () => discardComposer(key);

  // ---- Shortcuts -----------------------------------------------------------------------------

  useComposeAction('compose.send', () => send(), isActive);
  useComposeAction(
    'compose.send_later',
    () => setPicker('send_later'),
    isActive,
    scheduledSend !== null,
  );
  useComposeAction(
    'compose.cc',
    () => {
      setShowCc(true);
      setRecipientsOpen(true);
      requestAnimationFrame(() => ccRef.current?.focus());
    },
    isActive,
  );
  useComposeAction(
    'compose.bcc',
    () => {
      setShowBcc(true);
      setRecipientsOpen(true);
      requestAnimationFrame(() => bccRef.current?.focus());
    },
    isActive,
  );
  useComposeAction('compose.template', () => setPicker('template'), isActive);
  useComposeAction('compose.attach', () => fileRef.current?.click(), isActive);
  useComposeAction('compose.discard', discard, isActive);
  useComposeAction(
    'compose.fullscreen',
    () => setComposerMode(key, mode === 'fullscreen' ? 'panel' : 'fullscreen'),
    isActive,
  );
  useComposeAction('compose.switch_from', () => setPicker('from'), isActive, fromCount > 1);
  useComposeAction('compose.remind', () => setPicker('remind'), isActive);

  // ---- Pickers -------------------------------------------------------------------------------

  const now = new Date();
  const timeLabel = (at: Date) => formatSnoozeTime(at, now, timeZone);
  const pickerOptions = (): PickerOption[] => {
    switch (picker) {
      case 'template':
        return templates.map((t) => ({
          id: t.id,
          label: t.name,
          group: 'Templates',
          ...(t.subject ? { detail: t.subject } : {}),
        }));
      case 'from':
        return fromChoices.flatMap((group) =>
          group.aliases.map((a) => ({
            id: a.id,
            label: aliasLabel(a),
            // One group per account once more than one is linked; with several workspaces,
            // one group per workspace, each address named with its account.
            ...(multi
              ? {
                  group:
                    workspaceNames.get(
                      mailboxes.find((e) => e.mailbox.id === group.mailbox.id)?.mailbox
                        .organizationId ?? '',
                    ) ?? 'From',
                  detail:
                    mailboxes.find((e) => e.mailbox.id === group.mailbox.id)?.name ??
                    group.mailbox.address,
                }
              : {
                  group:
                    fromChoices.length > 1
                      ? (mailboxes.find((e) => e.mailbox.id === group.mailbox.id)?.name ??
                        group.mailbox.address)
                      : 'From',
                }),
            checked: a.id === alias?.id,
          })),
        );
      case 'signature':
        return [
          { id: 'none', label: 'No signature', group: 'Signature', checked: !signature },
          ...signatures.map((s) => ({
            id: s.id,
            label: s.name,
            group: 'Signature',
            checked: s.id === signature?.id,
          })),
        ];
      case 'send_later':
        return [
          ...sendLaterPresets(now, timeZone).map((p) => ({
            id: p.at.toISOString(),
            label: p.label,
            detail: timeLabel(p.at),
            group: 'Send later',
          })),
          { id: 'custom', label: 'Custom time…', group: 'Send later' },
        ];
      case 'remind':
        return [
          ...reminderPresets(now, timeZone).map((p) => ({
            id: p.at.toISOString(),
            label: p.label,
            detail: timeLabel(p.at),
            group: 'Remind me if no reply',
          })),
          { id: 'custom', label: 'Custom time…', group: 'Remind me if no reply' },
          ...(remindAt
            ? [{ id: 'none', label: 'Don’t remind me', group: 'Remind me if no reply' }]
            : []),
        ];
      default:
        return [];
    }
  };

  const insertTemplate = (template: Template) => {
    const values = templateValuesFor(fields.to[0], { name: alias?.displayName ?? null });
    const editor = editorRef.current;
    if (!editor) return;
    if (template.doc) {
      const filled = fillTemplateDoc(template.doc, values) as JSONContent;
      editor.insertContent(filled.content ?? []);
    } else {
      editor.insertContent(template.html);
      editor.setContent(fillTemplateDoc(editor.getDoc() as Record<string, unknown>, values));
    }
    const patch: Parameters<typeof session.edit>[0] = {};
    if (!fieldsRef.current.subject.trim() && template.subject)
      patch.subject = fillTemplateText(template.subject, values);
    if (template.attachments.length > 0) {
      const have = new Set(fieldsRef.current.attachments.map((a) => a.blobId));
      patch.attachments = [
        ...fieldsRef.current.attachments,
        ...storedToDraft(template.attachments).filter((a) => !have.has(a.blobId)),
      ];
    }
    if (Object.keys(patch).length > 0) session.edit(patch);
  };

  const choose = (id: string) => {
    const kind = picker;
    setPicker(null);
    switch (kind) {
      case 'template': {
        const template = templates.find((t) => t.id === id);
        if (template) afterPicker.current = () => insertTemplate(template);
        break;
      }
      case 'from': {
        const next = allAliases.find((a) => a.id === id);
        if (!next) break;
        const previousDefault = alias?.defaultSignatureId ?? null;
        const keepSignature = fields.signatureId !== null && fields.signatureId !== previousDefault;
        const nextWorkspace = mailboxes.find((e) => e.mailbox.id === next.mailboxId)?.mailbox
          .organizationId;
        if (multi && nextWorkspace && nextWorkspace !== draftWorkspace(draft.id)) {
          // Another workspace's address: the draft moves there (signatures are per workspace).
          rememberFrom({ mailboxId: next.mailboxId, aliasId: next.id });
          void moveComposerToWorkspace(key, {
            mailboxId: next.mailboxId,
            aliasId: next.id,
            signatureId: next.defaultSignatureId,
          });
          break;
        }
        session.edit({
          // Another account's address: the next save moves the draft to that mailbox.
          ...(next.mailboxId !== fields.mailboxId ? { mailboxId: next.mailboxId } : {}),
          aliasId: next.id,
          ...(keepSignature ? {} : { signatureId: next.defaultSignatureId }),
        });
        rememberFrom({ mailboxId: next.mailboxId, aliasId: next.id });
        break;
      }
      case 'signature':
        session.edit({ signatureId: id === 'none' ? null : (id as Id<'sig'>) });
        break;
      case 'send_later':
        if (id === 'custom') afterPicker.current = () => setCustomTime('send_later');
        else afterPicker.current = () => send(new Date(id));
        break;
      case 'remind':
        if (id === 'custom') afterPicker.current = () => setCustomTime('remind');
        else setRemindAt(id === 'none' ? null : new Date(id));
        break;
    }
  };

  // ---- Render --------------------------------------------------------------------------------

  const statusText =
    state.saveState === 'saving'
      ? 'Saving…'
      : state.saveState === 'pending'
        ? ''
        : state.saveState === 'retrying'
          ? 'Not saved yet'
          : state.saveState === 'failed'
            ? 'Not saved'
            : draft.revision > 1
              ? 'Saved'
              : '';
  const title =
    draft.kind === 'new'
      ? fields.subject.trim() || 'New message'
      : `${draft.kind === 'forward' ? 'Forward' : draft.kind === 'reply_all' ? 'Reply all' : 'Reply'}: ${fields.subject || 'No subject'}`;
  const sendHint = useShortcutHint('compose.send');
  const fileAttachments = fields.attachments.filter((a) => !a.inline);
  const editorContent =
    fields.doc ??
    (state.storedHtml
      ? resolveCidImages(state.storedHtml, fields.attachments, (blobId) =>
          ownedBlobUrl(blobId, draftWorkspace(draft.id)),
        )
      : null);

  const recipientsSuggest = useCallback(
    async (q: string): Promise<RecipientSuggestion[]> => {
      const list = await suggestContactsAcross(q, 8, fromWorkspace);
      return list.map((s) => ({
        email: s.address,
        ...(s.name ? { name: s.name } : {}),
      }));
    },
    [fromWorkspace],
  );

  // One notice at a time, the most pressing first; nothing here is also said by a toast.
  // A draft sent from a mailbox outside our accounts doesn't depend on them.
  const accountNotice = otherMailbox ? null : mailbox && mailbox.status === 'reconnect_required' ? (
    <InlineNotice
      data-testid="composer-reconnect"
      icon={<IconAlertTriangle stroke={1.75} />}
      action={
        mailbox.provider !== 'imap' ? (
          <Button size="xs" variant="outline" onClick={() => void allowChanges(mailbox)}>
            Reconnect
          </Button>
        ) : null
      }
    >
      Reconnect to send. The draft is saved.
    </InlineNotice>
  ) : mailbox && mailbox.capabilities.send !== true ? (
    <InlineNotice
      data-testid="composer-send-unavailable"
      icon={<IconAlertTriangle stroke={1.75} />}
      action={
        mailbox.provider === 'imap' ? (
          <Link
            {...accountsLink({ mailboxId: mailbox.id })}
            className="text-ui font-medium text-accent-text underline-offset-2 hover:underline"
          >
            {mailbox.capabilities.smtpLoginRejected ? 'Fix login' : 'Set up sending'}
          </Link>
        ) : (
          <Button size="xs" variant="outline" onClick={() => void allowChanges(mailbox)}>
            Allow sending
          </Button>
        )
      }
    >
      {mailbox.capabilities.smtpLoginRejected
        ? 'The SMTP server rejected the login. Waiting mail sends once it’s fixed.'
        : 'This account can’t send yet. Drafts still save.'}
    </InlineNotice>
  ) : null;
  const warning = <IconAlertTriangle stroke={1.75} />;
  // An extension's notice comes first (one notice at a time).
  const notice =
    additions.notice != null ? (
      additions.notice
    ) : problem ? (
      <InlineNotice data-testid="composer-problem" role="alert" icon={warning}>
        {problem}
      </InlineNotice>
    ) : state.editedElsewhere ? (
      <InlineNotice data-testid="composer-edited-elsewhere" icon={warning}>
        Edited elsewhere, so it wasn’t sent. Check this version, then send again.
      </InlineNotice>
    ) : draft.state === 'failed' && draft.failure ? (
      <InlineNotice data-testid="composer-failure" icon={warning}>
        {FAILURE_TEXT[draft.failure.code].label}
      </InlineNotice>
    ) : accountNotice ? (
      accountNotice
    ) : state.saveState === 'failed' && state.error ? (
      <InlineNotice icon={warning}>{state.error}</InlineNotice>
    ) : state.forkedFrom ? (
      <InlineNotice data-testid="composer-forked">
        Edited elsewhere: your version kept as a copy.
      </InlineNotice>
    ) : state.deletedElsewhere ? (
      <InlineNotice data-testid="composer-notice">
        Discarded in another window. Keep typing to save it again as a new draft.
      </InlineNotice>
    ) : draft.notice === 'provider_copy' ? (
      <InlineNotice data-testid="composer-notice">
        This is the version edited at your provider, kept beside yours.
      </InlineNotice>
    ) : draft.notice === 'deleted_at_provider' ? (
      <InlineNotice data-testid="composer-notice">
        Deleted at your provider; kept here.
      </InlineNotice>
    ) : draft.notice === 'save_refused' ? (
      <InlineNotice data-testid="composer-notice" icon={warning}>
        Your provider refused the latest version
        {draft.noticeCode ? ` (${refusalText(draft.noticeCode)})` : ''}. It stays here until your
        next change.
      </InlineNotice>
    ) : null;

  const recipientCount = fields.to.length + fields.cc.length + fields.bcc.length;
  const recipientsFolded = !recipientsOpen && recipientCount > 0;
  const openRecipients = (focus: 'to' | 'cc' | 'bcc' = 'to') => {
    setRecipientsOpen(true);
    if (focus === 'cc') setShowCc(true);
    if (focus === 'bcc') setShowBcc(true);
    requestAnimationFrame(() => {
      const ref = focus === 'cc' ? ccRef : focus === 'bcc' ? bccRef : null;
      const input =
        ref?.current ?? recipientsRef.current?.querySelector<HTMLInputElement>('[role="combobox"]');
      input?.focus();
    });
  };
  const ccToggles = (
    <>
      {!showCc ? (
        <Button
          size="xs"
          variant="ghost"
          className="text-fg-tertiary hover:text-fg"
          onClick={() => openRecipients('cc')}
        >
          Cc
        </Button>
      ) : null}
      {!showBcc ? (
        <Button
          size="xs"
          variant="ghost"
          className="text-fg-tertiary hover:text-fg"
          onClick={() => openRecipients('bcc')}
        >
          Bcc
        </Button>
      ) : null}
      {!showSubject ? (
        <Button
          size="xs"
          variant="ghost"
          data-testid="composer-show-subject"
          className="text-fg-tertiary hover:text-fg"
          onClick={() => setShowSubject(true)}
        >
          Subject
        </Button>
      ) : null}
    </>
  );

  return (
    <ComposerSurface
      ref={rootRef}
      // ComposeHost never renders a minimized entry: it is only a tray item.
      mode={mode as Exclude<typeof mode, 'minimized'>}
      label={draft.kind === 'new' ? 'New message' : title}
      title={title}
      status={statusText}
      data-composer-key={key}
      data-draft-id={draft.id}
      onClose={close}
      onMinimize={() => minimizeComposer(key)}
      onToggleFullscreen={() =>
        setComposerMode(key, mode === 'fullscreen' ? 'panel' : 'fullscreen')
      }
      onKeyDown={(event) => {
        // Keys from its pickers bubble here through React's portal tree: only the composer's
        // own elements count.
        const inside = rootRef.current?.contains(event.target as Node) ?? false;
        if (!inside || pickerOpen.current) return;
        // ProseMirror prevents the default of every Esc in the editor; other handled Escs (the
        // suggestions list, the link field) stop propagation instead.
        const fromEditor = (event.target as Element).closest?.('.ProseMirror') != null;
        if (
          event.key === 'Escape' &&
          (fromEditor || !event.defaultPrevented) &&
          !event.nativeEvent.isComposing
        ) {
          event.preventDefault();
          close();
        } else if (event.key === 'Tab' && mode === 'fullscreen') {
          trapFocus(event, rootRef.current);
        }
      }}
      footer={
        <div className="flex flex-wrap items-center gap-0.5">
          {primary.kind === 'action' ? (
            <>
              <Button
                size="sm"
                onClick={() =>
                  void primary.run().catch((error: unknown) =>
                    toast.error(`${primary.label} didn’t finish`, {
                      description: userMessage(error),
                    }),
                  )
                }
                disabled={primary.disabled}
                data-testid="composer-primary-action"
                className="me-1.5"
              >
                {primary.label}
              </Button>
              {primary.secondary ? (
                <Button
                  size="sm"
                  variant="ghost"
                  data-testid="composer-primary-secondary"
                  className="me-1.5 text-fg-tertiary"
                  onClick={() => {
                    const secondary = primary.secondary!;
                    void secondary.run().catch((error: unknown) =>
                      toast.error(`${secondary.label} didn’t finish`, {
                        description: userMessage(error),
                      }),
                    );
                  }}
                >
                  {primary.secondary.label}
                </Button>
              ) : null}
            </>
          ) : (
            <Button
              size="sm"
              onClick={() => send()}
              disabled={primary.disabled}
              data-testid="composer-send"
              className="me-1.5"
            >
              <IconSend data-icon="inline-start" stroke={1.75} />
              {primary.kind === 'send' ? primary.label : 'Send'}
              {sendHint?.keys[0] ? <Kbd aria-hidden>{sendHint.keys[0].join('')}</Kbd> : null}
            </Button>
          )}
          {scheduledSend ? (
            <ShortcutButton
              label="Send later"
              actionId="compose.send_later"
              onClick={() => setPicker('send_later')}
            >
              <IconClockHour4 stroke={1.75} />
            </ShortcutButton>
          ) : null}
          <ShortcutButton
            label="Remind me if no reply"
            actionId="compose.remind"
            onClick={() => setPicker('remind')}
          >
            <IconBell stroke={1.75} />
          </ShortcutButton>
          <ShortcutButton
            label="Attach files"
            actionId="compose.attach"
            onClick={() => fileRef.current?.click()}
          >
            <IconPaperclip stroke={1.75} />
          </ShortcutButton>
          <ShortcutButton
            label="Insert template"
            actionId="compose.template"
            onClick={() => setPicker('template')}
          >
            <IconTemplate stroke={1.75} />
          </ShortcutButton>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Show formatting"
                  aria-pressed={formattingPinned}
                  data-testid="composer-formatting"
                  onClick={() => setFormattingPinned(!formattingPinned)}
                  className={
                    formattingPinned
                      ? 'bg-selected text-fg hover:bg-selected'
                      : 'text-fg-tertiary hover:bg-hover hover:text-fg'
                  }
                />
              }
            >
              <IconTextSize stroke={1.75} />
            </TooltipTrigger>
            <TooltipContent side="top">
              {formattingPinned ? 'Show formatting on selection only' : 'Keep formatting shown'}
            </TooltipContent>
          </Tooltip>
          <RewriteMenu editor={() => editorRef.current?.editor} />
          {remindAt ? (
            <span
              data-testid="composer-remind"
              className="ms-1 inline-flex h-6 items-center gap-1 rounded-md bg-hover ps-2 pe-0.5 text-xs text-fg-secondary"
            >
              <IconBell className="size-3.5 text-fg-tertiary" stroke={1.75} />
              {timeLabel(remindAt)}
              <button
                type="button"
                aria-label="Don’t remind me"
                onClick={() => setRemindAt(null)}
                className="flex size-5 items-center justify-center rounded-sm text-fg-tertiary outline-none hover:bg-selected hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
              >
                <IconX className="size-3" stroke={2} />
              </button>
            </span>
          ) : null}
          <div className="ms-auto">
            <ShortcutButton
              label="Discard draft"
              actionId="compose.discard"
              onClick={discard}
              testId="composer-discard"
            >
              <IconTrash stroke={1.75} />
            </ShortcutButton>
          </div>
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            data-testid="composer-file-input"
            onChange={(event) => {
              const files = [...(event.target.files ?? [])];
              event.target.value = '';
              for (const file of files) void upload(file, false);
            }}
          />
        </div>
      }
    >
      {notice || additions.banner != null || draft.createdBy === 'ai' ? (
        <div className="flex flex-col gap-2 px-3 pb-1.5">
          {notice}
          {additions.banner}
          {draft.createdBy === 'ai' ? (
            <div data-testid="composer-ai-mark" className="px-1">
              <AiMark />
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-col py-0.5">
        {fromCount > 1 ? (
          <ComposerField label="From">
            <button
              type="button"
              data-testid="composer-from"
              onClick={() => setPicker('from')}
              className="-mx-1.5 min-w-0 truncate rounded-md px-1.5 py-0.5 text-start text-fg outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
            >
              {alias ? aliasLabel(alias) : (draft.from?.email ?? '')}
            </button>
          </ComposerField>
        ) : null}
        {recipientsFolded ? (
          <RecipientSummary
            groups={[
              { label: 'To', list: fields.to },
              ...(fields.cc.length > 0 ? [{ label: 'Cc', list: fields.cc }] : []),
              ...(fields.bcc.length > 0 ? [{ label: 'Bcc', list: fields.bcc }] : []),
            ]}
            onOpen={() => openRecipients()}
            trailing={<div className="flex shrink-0 items-center gap-0.5">{ccToggles}</div>}
          />
        ) : (
          <div
            ref={recipientsRef}
            className="flex flex-col"
            onBlur={(event) => {
              // Folds once focus leaves To, Cc and Bcc (suggestions keep focus in the input).
              const next = event.relatedTarget as Node | null;
              if (next && event.currentTarget.contains(next)) return;
              setRecipientsOpen(false);
            }}
            onFocus={() => setRecipientsOpen(true)}
          >
            <RecipientField
              {...COMPOSER_RECIPIENT_ROW}
              label="To"
              data-testid="composer-to"
              value={fields.to}
              onChange={(next) => session.edit({ to: toCompose(next) })}
              suggest={recipientsSuggest}
              isValid={validAddress}
              avatar={avatar}
              autoFocus={entry.focus === 'to'}
              trailing={ccToggles}
            />
            {showCc ? (
              <RecipientField
                {...COMPOSER_RECIPIENT_ROW}
                label="Cc"
                data-testid="composer-cc"
                inputRef={ccRef}
                value={fields.cc}
                onChange={(next) => session.edit({ cc: toCompose(next) })}
                suggest={recipientsSuggest}
                isValid={validAddress}
                avatar={avatar}
              />
            ) : null}
            {showBcc ? (
              <RecipientField
                {...COMPOSER_RECIPIENT_ROW}
                label="Bcc"
                data-testid="composer-bcc"
                inputRef={bccRef}
                value={fields.bcc}
                onChange={(next) => session.edit({ bcc: toCompose(next) })}
                suggest={recipientsSuggest}
                isValid={validAddress}
                avatar={avatar}
              />
            ) : null}
          </div>
        )}
        {showSubject ? (
          <ComposerField label="Subject" htmlFor={`${key}-subject`}>
            <input
              id={`${key}-subject`}
              data-testid="composer-subject"
              value={fields.subject}
              maxLength={1000}
              autoComplete="off"
              autoFocus={mode === 'inline'}
              onChange={(event) =>
                session.edit({ subject: event.target.value.replace(/[\r\n]/g, ' ') })
              }
              className="h-8 w-full min-w-0 bg-transparent text-ui font-medium text-fg outline-none placeholder:text-fg-faint"
            />
          </ComposerField>
        ) : null}
      </div>
      {/* Read-only when an extension asks. */}
      <div className="contents" inert={readOnly}>
        <ComposerEditor
          // Not the draft id: a fork to a copy must not remount the editor while typing.
          key={`${key}-${state.contentVersion}`}
          ref={editorRef}
          label="Message"
          data-testid="composer-editor"
          placeholder={draft.kind === 'new' ? 'Write a message' : 'Write a reply'}
          initialContent={editorContent}
          onChange={onDocChange}
          onFiles={onFiles}
          // Shortcuts first: the editor's keymap would take ⌘/Ctrl chords for itself.
          onShortcutKey={(event) => engine.handleKeyDown(event)}
          autoFocus={entry.focus === 'body'}
          toolbar={formattingPinned ? true : 'selection'}
          className="min-h-40 flex-1 pt-1"
          contentClassName={mode === 'inline' ? 'min-h-28' : 'min-h-48'}
        />
      </div>
      {fileAttachments.length > 0 || uploads.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 px-4 pb-2" data-testid="composer-attachments">
          {fileAttachments.map((attachment) => (
            <AttachmentTile
              key={attachment.blobId}
              filename={attachment.filename}
              size={formatBytes(attachment.size)}
              mimeType={attachment.mimeType}
              onRemove={() =>
                session.edit({
                  attachments: fields.attachments.filter((a) => a.blobId !== attachment.blobId),
                })
              }
            />
          ))}
          {uploads.map((u) => (
            <AttachmentTile
              key={u.id}
              filename={u.filename}
              size={formatBytes(u.size)}
              mimeType={u.mimeType}
              progress={u.progress}
              {...(u.error ? { error: u.error } : {})}
              {...(u.retry ? { onRetry: u.retry } : {})}
              onRemove={() => setUploads((list) => list.filter((x) => x.id !== u.id))}
            />
          ))}
        </div>
      ) : null}
      <SignatureBlock
        signature={signature}
        options={bodyOptions}
        onChange={() => setPicker('signature')}
        hasChoices={signatures.length > 0}
      />
      {draft.quote ? (
        <ComposerQuote
          attribution={quote.data?.attribution ?? ''}
          omitted={!quoteShown}
          expanded={quoteExpanded}
          onExpandedChange={setQuoteExpanded}
          onOmit={() => session.edit({ quoteMode: 'omitted' })}
          onRestore={() => session.edit({ quoteMode: 'collapsed' })}
          onEdit={quote.data ? editQuote : undefined}
        >
          {quoteHtml ? (
            <MessageBodyFrame
              html={quoteHtml}
              title="Quoted message"
              options={bodyOptions}
              scheme={colorMode}
            />
          ) : (
            <div className="text-sm whitespace-pre-wrap text-fg-secondary">
              {quote.data?.text ?? ''}
            </div>
          )}
        </ComposerQuote>
      ) : null}
      <ListPicker
        open={picker !== null}
        title={
          picker === 'template'
            ? 'Insert template'
            : picker === 'from'
              ? 'Send from'
              : picker === 'signature'
                ? 'Signature'
                : picker === 'send_later'
                  ? 'Send later'
                  : 'Remind me if no reply'
        }
        options={pickerOptions()}
        onChoose={choose}
        onClose={() => setPicker(null)}
        onClosed={() => {
          const run = afterPicker.current;
          afterPicker.current = null;
          if (run) run();
          else editorRef.current?.focus();
        }}
      />
      <CustomTimeDialog
        open={customTime !== null}
        title={customTime === 'remind' ? 'Remind me if no reply' : 'Send later'}
        description={
          customTime === 'remind'
            ? 'The thread comes back to your Inbox at this time unless someone replies.'
            : scheduledNote(scheduledSend)
        }
        confirm={customTime === 'remind' ? 'Set reminder' : 'Schedule'}
        timeZone={timeZone}
        onClose={() => setCustomTime(null)}
        onChoose={(at) => {
          const kind = customTime;
          setCustomTime(null);
          if (kind === 'remind') setRemindAt(at);
          else send(at);
        }}
      />
    </ComposerSurface>
  );
}

function SignatureBlock({
  signature,
  options,
  onChange,
  hasChoices,
}: {
  signature: Signature | undefined;
  options: BodyDocumentOptions;
  onChange: () => void;
  hasChoices: boolean;
}) {
  const { mode: colorMode } = useTheme();
  const html = useFrameHtml(signature?.html) ?? '';
  if (!signature && !hasChoices) return null;
  return (
    <div className="px-3 pb-2" data-testid="composer-signature">
      <div className="flex items-center gap-1">
        <Button
          size="xs"
          variant="ghost"
          onClick={onChange}
          aria-label="Change signature"
          className="text-fg-tertiary hover:text-fg"
        >
          {signature ? `Signature: ${signature.name}` : 'Add signature'}
        </Button>
      </div>
      {signature && html ? (
        <div className="ms-1 border-s-2 border-border ps-3">
          <MessageBodyFrame html={html} title="Signature" options={options} scheme={colorMode} />
        </div>
      ) : null}
    </div>
  );
}
