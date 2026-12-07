// SPDX-License-Identifier: AGPL-3.0-only

// A list's (and its reader's) keyboard actions, on top of the shortcut engine. The keys come
// from the user's preset and overrides; triage actions go to the triage dispatcher.
import {
  canDispatchTriage,
  classifyTarget,
  dispatchTriage,
  TRIAGE_ACTION_IDS,
  type ActionSource,
  type TriageActionId,
  type TriageContext,
  type TriageTarget,
} from '@cophrase/client';
import type { MailView } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { useEffect, useRef } from 'react';
import {
  engine,
  registerTriageTarget,
  selection,
  useShortcutAction,
  useShortcutScope,
} from '../keyboard/engine.ts';

export interface ListKeys {
  next: () => void;
  previous: () => void;
  open: () => void;
  close: () => void;
  /** The thread under the cursor, or open in the reader. */
  current?: () => Id<'thr'> | undefined;
  /** Thread ids loaded in the list, for select-all. */
  loaded?: () => Id<'thr'>[];
  /** The reader is open over the list (activates the `reader` scope). */
  readerOpen?: boolean;
  openThreadId?: Id<'thr'> | undefined;
  view?: MailView | undefined;
  mailboxId?: Id<'mbx'> | undefined;
}

/** True when a key press belongs to a text field, a menu or a dialog rather than the list. */
export function isTypingTarget(target: EventTarget | null): boolean {
  const info = classifyTarget(target);
  return info.text || info.overlay;
}

/** Triage actions the list and reader implement (undo is global, in the keyboard provider). */
const THREAD_TRIAGE = TRIAGE_ACTION_IDS.filter(
  (id): id is Exclude<TriageActionId, 'undo'> => id !== 'undo',
);

/**
 * Movement, open/close, selection and triage keys for a thread list and its reader. Bindings
 * come from the shortcut settings; nothing fires while typing or inside dialogs and menus.
 */
export function useListKeys(keys: ListKeys, enabled = true) {
  const ref = useRef(keys);
  ref.current = keys;
  useShortcutScope('list', enabled);
  useShortcutScope('reader', enabled && keys.readerOpen === true);

  useShortcutAction('list.next', () => ref.current.next(), { when: enabled, repeatable: true });
  useShortcutAction('list.previous', () => ref.current.previous(), {
    when: enabled,
    repeatable: true,
  });
  useShortcutAction('thread.open', () => ref.current.open(), { when: enabled });
  useShortcutAction('thread.close', () => ref.current.close(), {
    when: enabled,
    enabled: () => ref.current.readerOpen ?? true,
  });
  useShortcutAction(
    'list.select',
    () => {
      const id = ref.current.current?.();
      if (id) selection.toggle(id);
    },
    { when: enabled && keys.current !== undefined },
  );
  useShortcutAction('list.select_all', () => selection.set(ref.current.loaded?.() ?? []), {
    when: enabled && keys.loaded !== undefined,
  });

  // The selection belongs to this list.
  useEffect(() => () => selection.clear(), []);

  // Triage keys hand the target to the triage dispatcher.
  useEffect(() => {
    if (!enabled) return;
    const context = (source: ActionSource): TriageContext => ({
      ...listTarget(ref.current),
      source,
      scope: ref.current.readerOpen ? 'reader' : 'list',
    });
    const off = THREAD_TRIAGE.map((id) =>
      engine.register(id, ({ source }) => dispatchTriage(id, context(source)) || undefined, {
        enabled: () => canDispatchTriage(id, context('keyboard')),
      }),
    );
    return () => off.forEach((unregister) => unregister());
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    return registerTriageTarget({
      get scope() {
        return ref.current.readerOpen ? 'reader' : 'list';
      },
      target: () => listTarget(ref.current),
    });
  }, [enabled]);
  // Availability of triage keys follows the reader and the selection.
  useEffect(() => engine.refresh(), [keys.readerOpen, keys.openThreadId]);
  useEffect(() => selection.subscribe(() => engine.refresh()), []);
}

function listTarget(keys: ListKeys): TriageTarget {
  const selected = selection.get();
  const current = keys.current?.();
  const fromSelection = selected.size > 0 && !keys.readerOpen;
  return {
    threadIds: fromSelection ? [...selected] : current ? [current] : [],
    fromSelection,
    openThreadId: keys.openThreadId,
    view: keys.view,
    mailboxId: keys.mailboxId,
  };
}

/** Ids of the rows a list has loaded, in order (unloaded windows are skipped). */
export function loadedIds(
  list: { rowAt(index: number): { id: Id<'thr'> } | undefined },
  total: number,
): Id<'thr'>[] {
  const ids: Id<'thr'>[] = [];
  for (let i = 0; i < total; i++) {
    const row = list.rowAt(i);
    if (row) ids.push(row.id);
  }
  return ids;
}
