// SPDX-License-Identifier: AGPL-3.0-only

// Action items on a thread: the built-in `extract_actions` skill (its answer is reused by the
// server while the thread is unchanged), shown as a card with each item's owner, due date and
// source, plus Copy and "Remind me". Remind me is an ordinary user command
// (`mail.thread.set_reminder` at 09:00 on the due day); without a due date, or once that time has
// passed, it asks for a time first.
import {
  actionItemCitations,
  dueText,
  customSnooze,
  localTimeZone,
  parseActionItems,
  reminderCommandAt,
  remindMeCommand,
  runAiTurn,
  type ActionItem,
  type RemindMeCommand,
} from '@cophrase/client';
import type { Citation } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { AiCard, AiThinking, Button, Input, toast } from '@cophrase/ui';
import { IconCopy, IconX } from '@tabler/icons-react';
import { useId, useState, useSyncExternalStore } from 'react';
import { apiForThread } from '../../mail/store.ts';
import { aiErrorMessage } from '../../errors.ts';

// ---- Per-thread results, kept for the page's session ------------------------------------------

interface ItemsState {
  status: 'running' | 'done' | 'error';
  items: ActionItem[];
  citations: Citation[];
  error?: string;
}

const states = new Map<string, ItemsState>();
const listeners = new Set<() => void>();
let version = 0;

function set(threadId: string, state: ItemsState | undefined) {
  if (state) states.set(threadId, state);
  else states.delete(threadId);
  version++;
  for (const listener of listeners) listener();
}

function useItemsState(threadId: string): ItemsState | undefined {
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => version,
  );
  return states.get(threadId);
}

/** Runs `extract_actions` on the thread into its card. */
export async function extractActionItems(threadId: Id<'thr'>): Promise<void> {
  if (states.get(threadId)?.status === 'running') return;
  set(threadId, { status: 'running', items: [], citations: [] });
  try {
    const result = await runAiTurn(apiForThread(threadId), {
      text: '/extract_actions',
      skillKey: 'extract_actions',
      threadId,
    });
    const parsed = parseActionItems(result.json);
    if (result.error || !parsed) {
      set(threadId, {
        status: 'error',
        items: [],
        citations: [],
        error: result.error ?? 'output_invalid',
      });
      return;
    }
    set(threadId, { status: 'done', items: parsed.items, citations: result.citations });
  } catch {
    set(threadId, { status: 'error', items: [], citations: [], error: 'network' });
  }
}

async function issueReminder(command: RemindMeCommand): Promise<boolean> {
  try {
    // A reminder is set in the thread's workspace.
    const response = await apiForThread(command.payload.threadId).commands.send(command);
    if (response.status === 'applied') {
      toast.success('Reminder set', {
        description: new Date(command.payload.at!).toLocaleString(undefined, {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        }),
      });
      return true;
    }
    toast.error('Couldn’t set the reminder');
  } catch {
    toast.error('Couldn’t set the reminder');
  }
  return false;
}

function today(timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date());
}

function ItemRow({
  item,
  citation,
  index,
  threadId,
}: {
  item: ActionItem;
  citation: Citation | null;
  index: number;
  threadId: Id<'thr'> | null;
}) {
  const ids = useId();
  const zone = localTimeZone();
  const [asking, setAsking] = useState(false);
  const [date, setDate] = useState(() => item.due ?? today(zone));
  const [time, setTime] = useState('09:00');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <li
      data-testid="action-item"
      className="group/item -mx-1.5 flex flex-col gap-0.5 rounded-md px-1.5 py-1.5 hover:bg-hover/60"
    >
      <div className="flex items-start gap-2">
        <span
          className="min-w-0 flex-1 text-ui whitespace-pre-wrap text-fg"
          data-testid="action-item-text"
        >
          {item.text}
        </span>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Copy"
          className="opacity-0 group-focus-within/item:opacity-100 group-hover/item:opacity-100 pointer-coarse:opacity-100"
          data-testid="action-item-copy"
          onClick={() =>
            void navigator.clipboard
              .writeText(item.text)
              .then(() => toast('Copied'))
              .catch(() => toast.error('Couldn’t copy'))
          }
        >
          <IconCopy />
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-fg-tertiary">
        {[
          item.owner ? (
            <span key="owner" data-testid="action-item-owner">
              {item.owner === 'me' ? 'You' : 'Someone else'}
            </span>
          ) : null,
          item.due ? (
            <span key="due" data-testid="action-item-due">
              {dueText(item.due)}
            </span>
          ) : null,
          citation ? (
            <span key="source" data-testid="action-item-source">
              From message {index + 1}
            </span>
          ) : null,
        ]
          .filter(Boolean)
          .flatMap((node, i) => (i === 0 ? [node] : [<span key={`dot${i}`}>·</span>, node]))}
        {threadId ? (
          <Button
            size="xs"
            variant="ghost"
            className="ms-auto h-5 px-1.5"
            data-testid="action-item-remind"
            disabled={busy}
            onClick={() => {
              const command = remindMeCommand(threadId, item, zone, new Date());
              if (!command) {
                setAsking(true);
                return;
              }
              setBusy(true);
              void issueReminder(command).finally(() => setBusy(false));
            }}
          >
            Remind me
          </Button>
        ) : null}
      </div>
      {asking && threadId ? (
        <form
          data-testid="action-item-remind-ask"
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const at = customSnooze(date, time, zone);
            if (!at) {
              setProblem('Choose a time in the future.');
              return;
            }
            setBusy(true);
            void issueReminder(reminderCommandAt(threadId, at))
              .then((ok) => ok && setAsking(false))
              .finally(() => setBusy(false));
          }}
        >
          <span className="text-xs text-fg-secondary">
            {item.due ? 'That date has passed. Remind me on' : 'Remind me on'}
          </span>
          <Input
            id={`${ids}-date`}
            type="date"
            aria-label="Date"
            data-testid="action-item-remind-date"
            className="h-7 w-36"
            value={date}
            onChange={(event) => {
              setProblem(null);
              setDate(event.target.value);
            }}
          />
          <Input
            type="time"
            aria-label="Time"
            data-testid="action-item-remind-time"
            className="h-7 w-28"
            value={time}
            onChange={(event) => {
              setProblem(null);
              setTime(event.target.value);
            }}
          />
          <Button type="submit" size="xs" disabled={busy} data-testid="action-item-remind-set">
            Set reminder
          </Button>
          <Button type="button" size="xs" variant="ghost" onClick={() => setAsking(false)}>
            Cancel
          </Button>
          {problem ? (
            <span role="alert" className="text-xs text-destructive">
              {problem}
            </span>
          ) : null}
        </form>
      ) : null}
    </li>
  );
}

/** Action items as a list (in the thread card and in the dock). */
export function ActionItemList({
  items,
  citations,
  threadId,
}: {
  items: readonly ActionItem[];
  citations: readonly Citation[];
  threadId: Id<'thr'> | null;
}) {
  if (items.length === 0) {
    return (
      <p className="text-sm text-fg-tertiary" data-testid="action-items-empty">
        No action items in this thread.
      </p>
    );
  }
  const sources = actionItemCitations(items, citations);
  // Number sources by first use, as the citations are listed.
  const numbers = new Map<Citation, number>();
  for (const source of sources)
    if (source && !numbers.has(source)) numbers.set(source, numbers.size);
  return (
    <ul className="flex flex-col" data-testid="action-items">
      {items.map((item, i) => {
        const source = sources[i] ?? null;
        return (
          <ItemRow
            key={i}
            item={item}
            citation={source}
            index={source ? (numbers.get(source) ?? 0) : 0}
            threadId={threadId}
          />
        );
      })}
    </ul>
  );
}

/** The thread's action-items card (after "Action items" ran). */
export function ActionItemsCard({ threadId }: { threadId: Id<'thr'> }) {
  const state = useItemsState(threadId);
  if (!state) return null;
  return (
    <AiCard
      data-testid="thread-action-items"
      title="Action items"
      actions={
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Hide action items"
          onClick={() => set(threadId, undefined)}
        >
          <IconX />
        </Button>
      }
    >
      {state.status === 'running' ? (
        <AiThinking />
      ) : state.status === 'error' ? (
        <div className="text-sm text-fg-secondary" role="alert" data-testid="action-items-error">
          {aiErrorMessage(state.error ?? 'internal')}
        </div>
      ) : (
        <ActionItemList items={state.items} citations={state.citations} threadId={threadId} />
      )}
    </AiCard>
  );
}

/** Whether the thread's action items are being extracted. */
export function useActionItemsRunning(threadId: string): boolean {
  return useItemsState(threadId)?.status === 'running';
}
