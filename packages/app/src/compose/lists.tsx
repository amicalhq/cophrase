// SPDX-License-Identifier: AGPL-3.0-only

// Drafts, Outbox and Scheduled: lists of the `draft` entity by state, each row with its status
// (undo window, "Not sent yet", failure reasons, "Reconnect to send") and its actions.
import {
  ComposeError,
  describeDraft,
  discardDraft,
  draftListOf,
  formatSnoozeTime,
  localTimeZone,
  sendDraft,
  sendLaterPresets,
  unsendDraft,
  type DraftAction,
  type DraftList,
  type DraftRow,
} from '@cophrase/client';
import { defaultUserSetting } from '@cophrase/contracts';
import {
  AppHeader,
  Button,
  cn,
  InlineNotice,
  Kbd,
  ListRow,
  ListRows,
  Notice,
  SkeletonRows,
  toast,
} from '@cophrase/ui';
import { IconClock, IconFile, IconPencil, IconPlugConnectedX, IconSend } from '@tabler/icons-react';
import { useLiveQuery } from '@tanstack/react-db';
import { useEffect, useMemo, useState } from 'react';
import { useShortcutHint } from '../keyboard/engine.ts';
import { allowChanges } from '../mail/allow-changes.ts';
import { listTime } from '../mail/format.ts';
import { useMailboxes } from '../mail/hooks.ts';
import { MailGate } from '../routes/mail.tsx';
import { useUserSetting } from '../settings.ts';
import { CustomTimeDialog, ListPicker } from './pickers.tsx';
import { scheduledNote, useScheduledSend } from './scheduled.ts';
import { composeCollections, draftApi, openDraft, openNewMessage, undoSend } from './store.ts';
import { userMessage } from '../errors.ts';

const GENERAL_DEFAULTS = defaultUserSetting('general');

const TITLES: Record<DraftList, string> = {
  drafts: 'Drafts',
  outbox: 'Outbox',
  scheduled: 'Scheduled',
};

const EMPTY: Record<DraftList, [string, string]> = {
  drafts: ['No drafts', 'Messages you start and don’t send wait here.'],
  outbox: ['All sent', 'Messages on their way, and any that couldn’t go, show here.'],
  scheduled: ['Nothing scheduled', 'Pick Send later in the composer to send at a set time.'],
};

const ACTION_LABELS: Record<DraftAction, string> = {
  undo: 'Undo',
  edit: 'Edit',
  send_now: 'Send now',
  reschedule: 'Reschedule',
  send_again: 'Send again',
  discard: 'Discard',
  reconnect: 'Reconnect',
};

function useNow(intervalMs: number, active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs, active]);
  return now;
}

function errorText(error: unknown) {
  return userMessage(error);
}

/** Runs a list action; queued drafts are unsent before they change. */
async function run(action: DraftAction, draft: DraftRow, extra: { sendAt?: Date } = {}) {
  // The draft's own workspace (with several, each draft lives in one).
  const api = draftApi(draft.id);
  try {
    switch (action) {
      case 'undo':
        return void (await undoSend(draft.id));
      case 'edit':
        if (draft.state === 'queued') {
          const result = await unsendDraft(api, draft.id);
          if (result.outcome === 'too_late') {
            toast(result.state === 'sent' ? 'Already sent' : 'Already sending', {
              id: `draft-${draft.id}`,
            });
            return;
          }
        }
        return void (await openDraft(draft.id));
      case 'send_now':
      case 'send_again':
      case 'reschedule': {
        if (draft.state === 'queued') {
          const result = await unsendDraft(api, draft.id);
          if (result.outcome === 'too_late') {
            toast('Already sending', { id: `draft-${draft.id}` });
            return;
          }
        }
        await sendDraft(
          api,
          { id: draft.id, ...(extra.sendAt ? { sendAt: extra.sendAt.toISOString() } : {}) },
          { expectedRevision: draft.editedRevision },
        );
        toast(extra.sendAt ? 'Rescheduled' : 'Sending…', { id: `draft-${draft.id}` });
        return;
      }
      case 'discard':
        await discardDraft(api, draft.id);
        toast('Draft discarded', { id: `draft-${draft.id}` });
        return;
      case 'reconnect':
        return;
    }
  } catch (error) {
    if (error instanceof ComposeError && error.code === 'revision_mismatch') {
      toast('Edited elsewhere, so it wasn’t sent', {
        id: `draft-${draft.id}`,
        action: { label: 'Open', onClick: () => void openDraft(draft.id) },
      });
      return;
    }
    toast.error('That didn’t work', { id: `draft-${draft.id}`, description: errorText(error) });
  }
}

function recipientsLine(draft: DraftRow): string {
  const all = [...draft.to, ...draft.cc, ...draft.bcc];
  if (all.length === 0) return 'No recipients';
  return all.map((a) => a.name || a.email).join(', ');
}

export function DraftListPage({ list }: { list: DraftList }) {
  return (
    <MailGate title={TITLES[list]}>
      <DraftListBody list={list} />
    </MailGate>
  );
}

function DraftListBody({ list }: { list: DraftList }) {
  const { drafts } = composeCollections();
  const { data, isReady } = useLiveQuery({ query: (q) => q.from({ draft: drafts }) });
  const { entries } = useMailboxes();
  const mailboxes = useMemo(
    () => new Map(entries.map((e) => [e.mailbox.id as string, e])),
    [entries],
  );
  const composeHint = useShortcutHint('compose.new');
  const timeZone = useUserSetting('general', GENERAL_DEFAULTS).value.timeZone ?? localTimeZone();
  const now = useNow(1000, list === 'outbox');
  const scheduledSend = useScheduledSend();
  const [reschedule, setReschedule] = useState<DraftRow | null>(null);
  const [custom, setCustom] = useState<DraftRow | null>(null);

  const rows = useMemo(() => {
    const shown = data.filter((d) => draftListOf(d) === list);
    return shown.sort((a, b) =>
      list === 'scheduled'
        ? (a.sendAt ?? '').localeCompare(b.sendAt ?? '')
        : b.updatedAt.localeCompare(a.updatedAt),
    );
  }, [data, list]);

  const formatTime = (iso: string) => formatSnoozeTime(new Date(iso), new Date(now), timeZone);
  const Icon = list === 'drafts' ? IconFile : list === 'outbox' ? IconSend : IconClock;

  // Mail waiting on a reconnect sits under one notice per account instead of a badge per row.
  const sections = useMemo(() => {
    const waiting = new Map<string, DraftRow[]>();
    const rest: DraftRow[] = [];
    for (const draft of rows) {
      const mailbox = mailboxes.get(draft.mailboxId)?.mailbox;
      const status = describeDraft(draft, { now, mailbox, formatTime });
      if (list === 'outbox' && status.actions.includes('reconnect')) {
        waiting.set(draft.mailboxId, [...(waiting.get(draft.mailboxId) ?? []), draft]);
      } else rest.push(draft);
    }
    return { waiting: [...waiting.entries()], rest };
    // `formatTime` reads only `now` and `timeZone`.
  }, [rows, mailboxes, now, timeZone, list]);

  const renderRow = (draft: DraftRow, waiting: boolean) => {
    const mailbox = mailboxes.get(draft.mailboxId)?.mailbox;
    const status = describeDraft(draft, { now, mailbox, formatTime });
    const actions = status.actions.filter(
      (a) => a !== 'edit' && a !== 'reconnect' && (a !== 'reschedule' || scheduledSend !== null),
    );
    const scheduled = list === 'scheduled' && status.tone === 'muted' && draft.sendAt;
    const statusLabel = waiting ? 'Waiting' : status.label;
    // Drafts say "Draft" on every row: the time says more there.
    const quiet = list === 'drafts' && status.tone === 'muted';
    const statusText = (
      <span
        data-testid="draft-status"
        className={cn(
          status.tone === 'danger' && !waiting
            ? 'font-medium text-destructive'
            : status.tone === 'warning' && !waiting
              ? 'font-medium text-fg-secondary'
              : 'text-fg-tertiary',
        )}
      >
        {statusLabel}
      </span>
    );
    return (
      <ListRow
        key={draft.id}
        data-testid="draft-row"
        data-draft-id={draft.id}
        primary={recipientsLine(draft)}
        avatarName={recipientsLine(draft)}
        subject={draft.subject || '(no subject)'}
        {...(draft.snippet ? { preview: draft.snippet } : {})}
        onOpen={() => void run('edit', draft)}
        openLabel={`${draft.subject || '(no subject)'}, to ${recipientsLine(draft)}`}
        {...(list === 'drafts' && !quiet ? { indicators: statusText } : {})}
        time={
          scheduled ? (
            <span
              data-testid="draft-status"
              className="inline-flex items-center gap-1 font-medium text-fg-secondary"
            >
              <IconClock className="size-3.5 text-fg-tertiary" stroke={1.75} />
              <span className="sr-only">Scheduled for </span>
              {formatTime(draft.sendAt ?? '')}
            </span>
          ) : list === 'drafts' ? (
            listTime(draft.updatedAt, new Date(now))
          ) : (
            statusText
          )
        }
        {...(scheduled ? {} : { timeISO: draft.updatedAt })}
        {...(actions.length > 0
          ? {
              actions: (
                <>
                  {actions.map((action) => (
                    <Button
                      key={action}
                      size="xs"
                      variant="ghost"
                      className={cn(
                        'bg-background',
                        action === 'discard'
                          ? 'text-fg-tertiary hover:text-fg'
                          : 'text-fg-secondary hover:text-fg',
                      )}
                      onClick={() => {
                        if (action === 'reschedule') setReschedule(draft);
                        else void run(action, draft);
                      }}
                    >
                      {ACTION_LABELS[action]}
                    </Button>
                  ))}
                </>
              ),
            }
          : {})}
      />
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <AppHeader
        title={
          <span className="flex items-baseline gap-2">
            {TITLES[list]}
            {rows.length > 0 ? (
              <span
                data-testid="list-count"
                className="text-xs font-normal text-fg-tertiary tabular-nums"
              >
                {rows.length}
              </span>
            ) : null}
          </span>
        }
      />
      {!isReady ? (
        <SkeletonRows count={6} className="pt-1" />
      ) : rows.length === 0 ? (
        <Notice data-testid="list-empty" icon={<Icon stroke={1.5} />} title={EMPTY[list][0]}>
          <p>{EMPTY[list][1]}</p>
          {list === 'drafts' ? (
            <Button
              size="sm"
              variant="outline"
              className="mt-3"
              onClick={() => void openNewMessage()}
            >
              <IconPencil data-icon="inline-start" stroke={1.75} />
              New message
              {composeHint?.keys[0] ? <Kbd aria-hidden>{composeHint.keys[0].join('')}</Kbd> : null}
            </Button>
          ) : null}
        </Notice>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto pt-1 pb-4" data-testid="draft-list">
          {sections.waiting.map(([mailboxId, waiting]) => {
            const entry = mailboxes.get(mailboxId);
            return (
              <section
                key={mailboxId}
                aria-label={`Waiting for ${entry?.name ?? 'an account'}`}
                data-testid="outbox-waiting"
                className="pb-3"
              >
                <div className="px-gutter pb-1">
                  <InlineNotice
                    icon={<IconPlugConnectedX stroke={1.75} />}
                    action={
                      entry && entry.mailbox.provider !== 'imap' ? (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => void allowChanges(entry.mailbox)}
                        >
                          Reconnect
                        </Button>
                      ) : null
                    }
                  >
                    <span className="font-medium text-fg">
                      {entry?.name ?? 'An account'} needs reconnecting
                    </span>
                    <span className="text-fg-tertiary"> · {waiting.length} waiting</span>
                  </InlineNotice>
                </div>
                <ListRows aria-label={`Waiting for ${entry?.name ?? 'an account'}`}>
                  {waiting.map((draft) => renderRow(draft, true))}
                </ListRows>
              </section>
            );
          })}
          {sections.rest.length > 0 ? (
            <ListRows aria-label={TITLES[list]}>
              {sections.rest.map((draft) => renderRow(draft, false))}
            </ListRows>
          ) : null}
        </div>
      )}
      <ListPicker
        open={reschedule !== null}
        title="Reschedule"
        options={[
          ...sendLaterPresets(new Date(), timeZone).map((p) => ({
            id: p.at.toISOString(),
            label: p.label,
            detail: formatSnoozeTime(p.at, new Date(), timeZone),
            group: 'Send at',
          })),
          { id: 'custom', label: 'Custom time…', group: 'Send at' },
        ]}
        onClose={() => setReschedule(null)}
        onChoose={(id) => {
          const draft = reschedule;
          setReschedule(null);
          if (!draft) return;
          if (id === 'custom') setCustom(draft);
          else void run('reschedule', draft, { sendAt: new Date(id) });
        }}
      />
      <CustomTimeDialog
        open={custom !== null}
        title="Reschedule"
        description={scheduledNote(scheduledSend)}
        confirm="Schedule"
        timeZone={timeZone}
        onClose={() => setCustom(null)}
        onChoose={(at) => {
          const draft = custom;
          setCustom(null);
          if (draft) void run('reschedule', draft, { sendAt: at });
        }}
      />
    </div>
  );
}
