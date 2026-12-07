// SPDX-License-Identifier: AGPL-3.0-only

// Triage controls: the buttons rows show on hover and the reader shows in its toolbar, the bulk
// selection bar, the custom snooze dialog and the "Allow changes" prompt.
import {
  blockMessage,
  canAllowChanges,
  customSnooze,
  SELECT_ALL_LIMIT,
  selectAllThreads,
  type ThreadListSource,
  localTimeZone,
  triageBlock,
  type TriageActionId,
  type TriageContext,
} from '@cophrase/client';
import type { MailView, ThreadSummary } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import {
  Button,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  toast,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@cophrase/ui';
import {
  IconArchive,
  IconCircleCheck,
  IconClock,
  IconFolderSymlink,
  IconMail,
  IconMailOpened,
  IconStar,
  IconStarOff,
  IconTag,
  IconTrash,
  IconX,
} from '@tabler/icons-react';
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { selection, useShortcutHint } from '../keyboard/engine.ts';
import { allowChanges, closeAllowChangesPrompt, useAllowChangesPrompt } from './allow-changes.ts';
import { useFullReaderOpen } from './reader-layout.tsx';
import { mailStore } from './store.ts';
import { mailboxName } from './triage-feedback.ts';
import {
  rememberThreads,
  runTriage,
  setCustomSnooze,
  snooze,
  summariesOf,
  useActiveList,
  useCustomSnooze,
  useTriage,
} from './triage.tsx';

// ---- Buttons ------------------------------------------------------------------------------------

const MOVING: ReadonlySet<TriageActionId> = new Set([
  'thread.done',
  'thread.archive',
  'thread.trash',
  'thread.spam',
  'thread.move',
  'thread.snooze',
]);

/** Why an action cannot run for these threads (every target blocked), or undefined. */
function blockedReason(actionId: TriageActionId, threads: readonly ThreadSummary[]) {
  if (threads.length === 0) return undefined;
  const mailboxes = mailStore().mailboxes.state;
  const reasons = threads.map((t) => ({
    mailboxId: t.mailboxId,
    reason: triageBlock(mailboxes.get(t.mailboxId), MOVING.has(actionId)),
  }));
  // Read-only mailboxes keep their buttons: clicking prompts to allow changes.
  if (reasons.every((r) => r.reason === 'move_unsupported'))
    return blockMessage('move_unsupported', mailboxName(reasons[0]!.mailboxId));
  return undefined;
}

/**
 * Runs a triage action from a button or menu item, or says why it can't run for these threads.
 * Read-only mailboxes still run it: the action prompts to allow changes.
 */
export function triggerTriage(
  actionId: TriageActionId,
  threads: readonly ThreadSummary[],
  context: () => TriageContext,
) {
  const blocked = blockedReason(actionId, threads);
  if (blocked) {
    toast.warning('Not available for this mailbox', {
      id: 'triage-unavailable',
      description: blocked,
    });
    return;
  }
  runTriage(actionId, context());
}

interface ActionButtonProps {
  actionId: TriageActionId;
  label: string;
  icon: ReactNode;
  context: () => TriageContext;
  threads: readonly ThreadSummary[];
  size?: 'icon-xs' | 'icon-sm';
}

function ActionButton({
  actionId,
  label,
  icon,
  context,
  threads,
  size = 'icon-sm',
}: ActionButtonProps) {
  const hint = useShortcutHint(actionId);
  const blocked = blockedReason(actionId, threads);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size={size}
            aria-label={label}
            aria-disabled={blocked ? true : undefined}
            data-action={actionId}
            title={blocked}
            className={cn(
              'text-fg-tertiary hover:bg-hover hover:text-fg',
              blocked && 'opacity-40 hover:bg-transparent hover:text-fg-tertiary',
            )}
            onClick={(event) => {
              event.stopPropagation();
              if (blocked) {
                toast.warning('Not available for this mailbox', {
                  id: 'triage-unavailable',
                  description: blocked,
                });
                return;
              }
              runTriage(actionId, context());
            }}
          />
        }
      >
        {icon}
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {blocked ?? label}
        {hint && !blocked ? <span className="ms-1 text-fg-tertiary">{hint.label}</span> : null}
      </TooltipContent>
    </Tooltip>
  );
}

export interface TriageButtonsProps {
  threads: readonly ThreadSummary[];
  context: () => TriageContext;
  /** Hover actions (compact) or the reader toolbar. */
  variant: 'row' | 'reader' | 'bulk';
  view?: MailView | undefined;
}

/** Done, trash, snooze, read and star (plus move and label outside rows). */
export function TriageButtons({ threads, context, variant, view }: TriageButtonsProps) {
  const size = variant === 'row' ? 'icon-xs' : 'icon-sm';
  const starred = threads.length > 0 && threads.every((t) => t.starred);
  const unread = threads.some((t) => t.unreadCount > 0);
  const common = { context, threads, size } as const;
  return (
    <>
      <ActionButton
        {...common}
        actionId={view === 'inbox' || view === undefined ? 'thread.done' : 'thread.archive'}
        label={view === 'inbox' || view === undefined ? 'Mark done' : 'Archive'}
        icon={
          view === 'inbox' || view === undefined ? (
            <IconCircleCheck stroke={1.75} />
          ) : (
            <IconArchive stroke={1.75} />
          )
        }
      />
      <ActionButton
        {...common}
        actionId="thread.snooze"
        label="Snooze"
        icon={<IconClock stroke={1.75} />}
      />
      <ActionButton
        {...common}
        actionId="thread.trash"
        label={view === 'trash' ? 'Restore from Trash' : 'Move to Trash'}
        icon={<IconTrash stroke={1.75} />}
      />
      {variant !== 'row' ? (
        <>
          <ActionButton
            {...common}
            actionId="thread.move"
            label="Move to…"
            icon={<IconFolderSymlink stroke={1.75} />}
          />
          <ActionButton
            {...common}
            actionId="thread.label"
            label="Label…"
            icon={<IconTag stroke={1.75} />}
          />
        </>
      ) : null}
      <ActionButton
        {...common}
        actionId="thread.read_toggle"
        label={unread ? 'Mark as read' : 'Mark as unread'}
        icon={unread ? <IconMailOpened stroke={1.75} /> : <IconMail stroke={1.75} />}
      />
      <ActionButton
        {...common}
        actionId="thread.star"
        label={starred ? 'Unstar' : 'Star'}
        icon={starred ? <IconStarOff stroke={1.75} /> : <IconStar stroke={1.75} />}
      />
    </>
  );
}

// ---- Bulk selection bar -------------------------------------------------------------------------

function useSelection() {
  return useSyncExternalStore(
    (listener) => selection.subscribe(listener),
    () => selection.get(),
  );
}

/** The count bar while threads are selected: actions on all of them, select all, clear. */
function BulkBar() {
  const selected = useSelection();
  const list = useActiveList();
  // A thread open in full view covers the list: the selection stays, the bar returns with the list.
  const readerOver = useFullReaderOpen();
  /** Threads read so far while selecting all; null when not selecting. */
  const [loading, setLoading] = useState<number | null>(null);
  const [capped, setCapped] = useState<ThreadListSource | null>(null);
  const ids = useMemo(() => [...selected], [selected]);
  useEffect(() => {
    if (selected.size === 0) setCapped(null);
  }, [selected]);
  if (selected.size === 0 || !list || readerOver) return null;
  const isCapped = capped === list.source && selected.size >= SELECT_ALL_LIMIT;
  const threads = summariesOf(ids);
  const total = list.total();
  const context = (): TriageContext => ({
    threadIds: [...selection.get()],
    fromSelection: true,
    source: 'pointer',
    scope: 'list',
    view: list.source.view,
    mailboxId: list.source.mailboxId,
  });
  const selectAll = async () => {
    setLoading(0);
    try {
      const result = await selectAllThreads(mailStore().mail, list.source, {
        onProgress: (loaded) => setLoading(loaded),
      });
      rememberThreads(result.threads);
      selection.set(result.threads.map((t) => t.id));
      setCapped(result.capped ? list.source : null);
    } catch {
      toast.error('Couldn’t select every thread. Try again.');
    } finally {
      setLoading(null);
    }
  };
  // Inside the content frame, so the gap above its bottom edge holds whatever the frame's margin
  // is; fixed to the window only when the frame isn't there.
  const frame = document.querySelector<HTMLElement>('[data-slot="app-frame"]');
  const bar = (
    <div
      role="toolbar"
      aria-label="Selected threads"
      data-testid="selection-status"
      className={`${frame ? 'absolute' : 'fixed'} bottom-4 left-1/2 z-40 flex max-w-toast -translate-x-1/2 items-center gap-1 rounded-full border bg-popover py-1 ps-4 pe-1 text-ui shadow-popover`}
    >
      <span data-testid="selection-count" className="me-1 whitespace-nowrap tabular-nums">
        {selected.size.toLocaleString()} selected
      </span>
      {isCapped ? (
        <span data-testid="selection-capped" className="whitespace-nowrap text-fg-tertiary">
          The first {SELECT_ALL_LIMIT.toLocaleString()} are selected
        </span>
      ) : total > selected.size ? (
        <Button
          variant="ghost"
          size="sm"
          className="rounded-full"
          disabled={loading !== null}
          onClick={() => void selectAll()}
        >
          {loading !== null
            ? `Selecting ${loading.toLocaleString()} of ${Math.min(total, SELECT_ALL_LIMIT).toLocaleString()}…`
            : `Select all ${total.toLocaleString()}`}
        </Button>
      ) : null}
      <span className="mx-1 h-4 w-px bg-border" aria-hidden />
      <TriageButtons threads={threads} context={context} variant="bulk" view={list.source.view} />
      <Button
        variant="ghost"
        size="icon-sm"
        className="rounded-full"
        aria-label="Clear selection"
        onClick={() => selection.clear()}
      >
        <IconX stroke={1.75} />
      </Button>
    </div>
  );
  return frame ? createPortal(bar, frame) : bar;
}

// ---- Custom snooze ------------------------------------------------------------------------------

function zoneList(current: string): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  const zones = intl.supportedValuesOf?.('timeZone') ?? [];
  return zones.includes(current) ? zones : [current, ...zones];
}

function pad(n: number) {
  return String(n).padStart(2, '0');
}

function CustomSnoozeDialog() {
  const context = useCustomSnooze();
  const open = context !== null;
  const tomorrow = new Date(Date.now() + 86_400_000);
  const [date, setDate] = useState(
    `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`,
  );
  const [time, setTime] = useState('08:00');
  const [zone, setZone] = useState(localTimeZone);
  const zones = useMemo(() => zoneList(zone), [zone]);
  const until = customSnooze(date, time, zone);
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : setCustomSnooze(null))}>
      <DialogContent data-testid="snooze-dialog" className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Snooze until</DialogTitle>
          <DialogDescription>
            The thread leaves your Inbox and comes back at this time.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!context || !until) return;
            setCustomSnooze(null);
            snooze(context, until);
          }}
        >
          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="snooze-date">Date</Label>
              <Input
                id="snooze-date"
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                required
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="snooze-time">Time</Label>
              <Input
                id="snooze-time"
                type="time"
                value={time}
                onChange={(e) => setTime(e.target.value)}
                required
              />
            </div>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="snooze-zone">Time zone</Label>
            <select
              id="snooze-zone"
              value={zone}
              onChange={(e) => setZone(e.target.value)}
              className="h-8 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {zones.map((z) => (
                <option key={z} value={z}>
                  {z.replaceAll('_', ' ')}
                </option>
              ))}
            </select>
          </div>
          {!until ? (
            <p className="text-sm text-destructive" role="alert">
              Pick a time in the future.
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setCustomSnooze(null)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!until}>
              Snooze
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---- Allow changes ------------------------------------------------------------------------------

function AllowChangesDialog() {
  const prompt = useAllowChangesPrompt();
  const [pending, setPending] = useState<'finishing' | 'opening' | null>(null);
  const mailboxes = (prompt?.mailboxIds ?? [])
    .map((id) => mailStore().mailboxes.state.get(id as Id<'mbx'>))
    .filter((m) => m !== undefined && canAllowChanges(m));
  const first = mailboxes[0];
  const names = mailboxes.map((m) => mailboxName(m!.id));
  return (
    <Dialog
      open={prompt !== null && first !== undefined}
      onOpenChange={(next) => (next ? undefined : closeAllowChangesPrompt())}
    >
      <DialogContent data-testid="allow-changes-dialog" className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Allow changes to {names.join(' and ')}?</DialogTitle>
          <DialogDescription>
            CoPhrase can only read this mailbox. To archive, label, snooze and mark mail, sign in
            again and allow CoPhrase to change your mail. Nothing is deleted permanently.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" onClick={() => closeAllowChangesPrompt()}>
            Not now
          </Button>
          <Button
            disabled={pending !== null || !first}
            onClick={() => {
              if (!first) return;
              void (async () => {
                try {
                  // Signing in leaves the page: send queued changes first so none are lost.
                  const outbox = mailStore().outbox;
                  if (outbox.unsentKey() !== '') {
                    setPending('finishing');
                    await outbox.sent();
                  }
                  setPending('opening');
                  await allowChanges(first);
                  closeAllowChangesPrompt();
                } catch {
                  toast.error('Couldn’t start sign-in. Try again.');
                } finally {
                  setPending(null);
                }
              })();
            }}
          >
            {pending === 'finishing'
              ? 'Finishing changes…'
              : pending === 'opening'
                ? 'Opening…'
                : 'Allow changes'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Installs triage for the app shell and renders its bars and dialogs. */
export function TriageProvider({ children }: { children: ReactNode }) {
  useTriage();
  return (
    <>
      {children}
      <BulkBar />
      <CustomSnoozeDialog />
      <AllowChangesDialog />
    </>
  );
}

/** Row selection: a checkbox in place of the avatar while hovering or selecting. */
export function RowCheckbox({
  checked,
  onToggle,
  label,
}: {
  checked: boolean;
  onToggle: (event: React.MouseEvent) => void;
  label: string;
}) {
  return (
    <span className="pointer-events-auto relative flex size-5 items-center justify-center">
      <input
        type="checkbox"
        data-testid="row-checkbox"
        aria-label={label}
        checked={checked}
        onChange={() => {}}
        onClick={(event) => {
          event.stopPropagation();
          onToggle(event);
        }}
        className="size-3.5 cursor-pointer accent-brand"
      />
    </span>
  );
}
