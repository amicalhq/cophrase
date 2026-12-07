// SPDX-License-Identifier: AGPL-3.0-only

import {
  ACTION_INFO,
  fuzzyFilter,
  getPickerHost,
  PICKER_ACTIONS,
  type PickerKind,
  type PickerOption,
  type TriageContext,
} from '@cophrase/client';
import type { ShortcutActionId } from '@cophrase/contracts';
import { CommandPalette, type PaletteItem } from '@cophrase/ui';
import {
  IconArrowRight,
  IconBolt,
  IconCalendar,
  IconComponents,
  IconFolder,
  IconHistory,
  IconInbox,
  IconNews,
  IconSearch,
  IconSettings,
  IconSparkles,
  IconTag,
} from '@tabler/icons-react';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AddressAvatar } from '../avatars/avatars.tsx';
import { openNewMessage, useContactSuggestions } from '../compose/host.tsx';
import { useSkillPaletteEntries } from '../ai/palette-entries.ts';
import { useAiAvailable } from '../ai/settings/data.ts';
import { useCalendarPaletteEntries } from '../calendar/palette.ts';
import { BUILT_IN_VIEWS, VIEW_TITLES, type BuiltInView } from '../mail/format.ts';
import { useLabels, useMailboxes } from '../mail/hooks.ts';
import {
  currentTriageTarget,
  display,
  engine,
  useEngineSnapshot,
  type PaletteState,
} from './engine.ts';

interface Entry extends PaletteItem {
  keywords?: readonly string[];
  run: () => void;
}

const VIEW_ACTIONS: Partial<Record<BuiltInView, ShortcutActionId>> = {
  inbox: 'nav.inbox',
  starred: 'nav.starred',
};
/** Navigation actions the view entries already cover. */
const COVERED = new Set<ShortcutActionId>(['palette.open', 'nav.inbox', 'nav.starred']);

const PICKER_BY_ACTION = Object.fromEntries(
  Object.entries(PICKER_ACTIONS).map(([kind, action]) => [action, kind as PickerKind]),
) as Partial<Record<ShortcutActionId, PickerKind>>;

const SETTINGS = [
  { to: '/settings/accounts', label: 'Accounts' },
  { to: '/settings/appearance', label: 'Appearance' },
  { to: '/settings/shortcuts', label: 'Keyboard shortcuts' },
] as const;

/** Screens without a sidebar row: AI's (when the server offers AI) and, in development, the gallery. */
const AI_PAGES = [
  { to: '/briefs', label: 'Briefs', keywords: ['daily brief', 'ai'], icon: IconNews },
  { to: '/activity', label: 'AI activity', keywords: ['what ai did', 'log'], icon: IconHistory },
] as const;
const DEV_PAGES = [
  { to: '/_gallery', label: 'Components', keywords: ['gallery'], icon: IconComponents },
] as const;

const iconClass = 'text-fg-tertiary';

function shortcutFor(actionId: ShortcutActionId) {
  const binding = engine.getBindings()[actionId][0];
  return binding ? display(binding) : undefined;
}

interface PickerPage {
  kind: PickerKind;
  title: string;
  context: TriageContext;
  options: readonly PickerOption[] | null;
}

function pickerContext(): TriageContext | undefined {
  const target = currentTriageTarget();
  if (!target || target.threadIds.length === 0) return undefined;
  return { ...target, source: 'palette' };
}

/**
 * The ⌘K palette: actions in context, the user's AI skills (on an open thread), views, mailboxes,
 * labels, settings and mail search.
 */
export function Palette({ state, onClose }: { state: PaletteState; onClose: () => void }) {
  const navigate = useNavigate();
  const { entries: mailboxes } = useMailboxes();
  const labels = useLabels();
  const snapshot = useEngineSnapshot();
  const aiAvailable = useAiAvailable();
  const [query, setQuery] = useState('');
  const [page, setPage] = useState<PickerPage | null>(null);
  // Runs once the dialog has closed and returned focus, so actions that move focus keep it.
  const afterClose = useRef<(() => void) | null>(null);

  const close = (then?: () => void) => {
    afterClose.current = then ?? null;
    onClose();
  };

  const openPicker = (kind: PickerKind) => {
    const host = getPickerHost();
    const context = pickerContext();
    if (!host || !context) return false;
    setQuery('');
    const next: PickerPage = { kind, title: host.title(kind, context), context, options: null };
    setPage(next);
    void Promise.resolve(host.options(kind, context)).then(
      (options) => setPage((current) => (current === next ? { ...next, options } : current)),
      () => setPage((current) => (current === next ? { ...next, options: [] } : current)),
    );
    return true;
  };

  // Opened on a picker directly (the triage layer's `v`, `l`, `h`).
  useEffect(() => {
    if (!state.open) return;
    setQuery('');
    setPage(null);
    if (state.picker && !openPicker(state.picker)) onClose();
    // openPicker reads the current host and target only.
  }, [state.open, state.picker]);

  const rootEntries = useMemo((): Entry[] => {
    if (!state.open) return [];
    const go = (fn: () => unknown) => () => close(() => void fn());
    const out: Entry[] = [];
    const host = getPickerHost();
    const hasTarget = pickerContext() !== undefined;
    for (const actionId of engine.availableActions()) {
      if (COVERED.has(actionId)) continue;
      const info = ACTION_INFO[actionId];
      const picker = PICKER_BY_ACTION[actionId];
      out.push({
        id: `action:${actionId}`,
        label: info.title,
        group: info.group === 'Navigation' ? 'Go to' : 'Actions',
        keywords: info.keywords ?? [],
        icon: <IconBolt className={iconClass} />,
        shortcut: shortcutFor(actionId),
        run:
          picker && host && hasTarget
            ? () => void openPicker(picker)
            : go(() => engine.run(actionId, 'palette')),
      });
    }
    // Pickers can run without a dispatcher-backed action (the host applies the choice).
    for (const [actionId, picker] of Object.entries(PICKER_BY_ACTION)) {
      const id = actionId as ShortcutActionId;
      if (!host || !hasTarget || engine.isAvailable(id)) continue;
      out.push({
        id: `action:${id}`,
        label: ACTION_INFO[id].title,
        group: 'Actions',
        icon: <IconBolt className={iconClass} />,
        shortcut: shortcutFor(id),
        run: () => void openPicker(picker),
      });
    }
    for (const view of BUILT_IN_VIEWS) {
      const actionId = VIEW_ACTIONS[view];
      out.push({
        id: `view:${view}`,
        label: VIEW_TITLES[view],
        group: 'Go to',
        keywords: ['go to', 'view'],
        icon: <IconInbox className={iconClass} />,
        shortcut: actionId && engine.isAvailable(actionId) ? shortcutFor(actionId) : undefined,
        run: go(() =>
          view === 'inbox'
            ? navigate({ to: '/' })
            : navigate({ to: '/mail/$view', params: { view } }),
        ),
      });
    }
    for (const screen of [
      ...(aiAvailable ? AI_PAGES : []),
      ...(import.meta.env.DEV ? DEV_PAGES : []),
    ]) {
      const Icon = screen.icon;
      out.push({
        id: `page:${screen.to}`,
        label: screen.label,
        group: 'Go to',
        keywords: ['go to', ...screen.keywords],
        icon: <Icon className={iconClass} />,
        run: go(() => navigate({ to: screen.to })),
      });
    }
    return out;
    // `snapshot` re-evaluates availability when actions or bindings change.
  }, [state.open, snapshot, navigate, aiAvailable]);

  const searchEntries = useMemo((): Entry[] => {
    if (!state.open) return [];
    const go = (fn: () => unknown) => () => close(() => void fn());
    const names = new Map(mailboxes.map((m) => [m.mailbox.id as string, m.name]));
    const out: Entry[] = [];
    for (const entry of mailboxes) {
      out.push({
        id: `mailbox:${entry.mailbox.id}`,
        label: entry.name,
        detail: entry.mailbox.address,
        group: 'Mailboxes',
        keywords: [entry.mailbox.address],
        icon: <IconInbox className={iconClass} />,
        run: go(() => navigate({ to: '/', search: { mailbox: entry.mailbox.id } })),
      });
    }
    for (const label of labels) {
      const mailboxId = label.mailboxId;
      if (!mailboxId || !(label.type === 'user' || (label.isFolder && !label.systemId))) continue;
      out.push({
        id: `label:${label.id}`,
        label: label.name,
        detail: names.get(mailboxId) ?? '',
        group: 'Labels',
        icon: label.isFolder ? (
          <IconFolder className={iconClass} />
        ) : (
          <IconTag className={iconClass} />
        ),
        run: go(() =>
          navigate({
            to: '/mail/label/$labelId',
            params: { labelId: label.id },
            search: { mailbox: mailboxId },
          }),
        ),
      });
    }
    for (const setting of SETTINGS) {
      out.push({
        id: `settings:${setting.to}`,
        label: setting.label,
        group: 'Settings',
        keywords: ['settings', 'preferences'],
        icon: <IconSettings className={iconClass} />,
        run: go(() => navigate({ to: setting.to })),
      });
    }
    return out;
  }, [state.open, mailboxes, labels, navigate]);

  const calendarEntries: Entry[] = useCalendarPaletteEntries().map((entry) => ({
    id: entry.id,
    label: entry.label,
    ...(entry.detail ? { detail: entry.detail } : {}),
    group: 'Calendar',
    keywords: ['calendar', 'show', 'hide'],
    icon: <IconCalendar className={iconClass} />,
    run: () => close(entry.run),
  }));

  // The user's own skills, run on the open thread.
  const skillEntries: Entry[] = useSkillPaletteEntries().map((entry) => ({
    id: entry.id,
    label: entry.label,
    ...(entry.detail ? { detail: entry.detail } : {}),
    group: 'AI skills',
    keywords: ['ai', 'skill'],
    icon: <IconSparkles className={iconClass} />,
    run: () => close(entry.run),
  }));

  const contacts = useContactSuggestions(query, state.open && !page);
  const contactEntries: Entry[] = contacts.map((contact) => ({
    id: `write:${contact.address}`,
    label: `Write to ${contact.name || contact.address}`,
    ...(contact.name ? { detail: contact.address } : {}),
    group: 'Compose',
    icon: <AddressAvatar email={contact.address} name={contact.name} size={16} />,
    run: () =>
      close(
        () =>
          void openNewMessage({
            to: [{ email: contact.address, ...(contact.name ? { name: contact.name } : {}) }],
          }),
      ),
  }));

  let items: Entry[];
  if (page) {
    const options = page.options ?? [];
    items = fuzzyFilter(options, query, (o) => ({ label: o.label, keywords: o.keywords })).map(
      (option) => ({
        id: `option:${option.id}`,
        label: option.label,
        ...(option.detail ? { detail: option.detail } : {}),
        group: option.group ?? page.title,
        ...(option.checked ? { checked: true } : {}),
        icon: <IconArrowRight className={iconClass} />,
        run: () => {
          const host = getPickerHost();
          if (!host) return close();
          void Promise.resolve(host.choose(page.kind, option.id, page.context)).then((result) => {
            if (!result?.keepOpen) close();
          });
        },
      }),
    );
  } else {
    const text = (e: Entry) => ({ label: e.label, keywords: [e.group, ...(e.keywords ?? [])] });
    items = query.trim()
      ? [
          {
            id: 'search',
            label: `Search mail for “${query.trim()}”`,
            group: 'Search',
            icon: <IconSearch className={iconClass} />,
            run: () => {
              const q = query.trim();
              close(() => void navigate({ to: '/search', search: { q } }));
            },
          },
          ...fuzzyFilter(
            [...rootEntries, ...skillEntries, ...searchEntries, ...calendarEntries],
            query,
            text,
          ),
          ...contactEntries,
        ]
      : [...rootEntries, ...skillEntries];
  }
  const byId = new Map(items.map((item) => [item.id, item]));

  return (
    <CommandPalette
      open={state.open}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      onOpenChangeComplete={(open) => {
        if (open) return;
        const run = afterClose.current;
        afterClose.current = null;
        setPage(null);
        setQuery('');
        run?.();
      }}
      query={query}
      onQueryChange={setQuery}
      items={items}
      onSelect={(id) => byId.get(id)?.run()}
      page={page?.title}
      onBack={() => {
        setPage(null);
        setQuery('');
      }}
      loading={page !== null && page.options === null}
      placeholder={page ? `${page.title}…` : 'Type a command or search…'}
    />
  );
}
