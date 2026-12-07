// SPDX-License-Identifier: AGPL-3.0-only

// Calendars settings: per calendar, its color (a palette key; the provider's color mapped to the
// nearest key when none is chosen), whether it is shown, whether it notifies, whether it is in
// Today, and whether it counts for availability. Local to CoPhrase (`calendar.preference.set`);
// nothing changes at the provider. Creating, renaming and deleting a calendar do change it at the
// provider (calendars-manage.tsx).
import { EVENT_COLOR_KEYS, type EventColorKey } from '@cophrase/contracts';
import {
  Button,
  Card,
  cn,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  eventColor,
  Notice,
  SettingsEmpty,
  SettingsListRow,
  SettingsRowMenu,
  SettingsSection,
  SkeletonRows,
  Switch,
  toast,
} from '@cophrase/ui';
import { IconCheck } from '@tabler/icons-react';
import { Link } from '@tanstack/react-router';
import { useId } from 'react';
import { accountsLink } from '../../workspace/settings-links.ts';
import { useSettingsWorkspace } from '../../workspace/scope.tsx';
import { useCalendarAvailable } from '../../calendar/beside-mail.ts';
import { useCalendarEntries, type CalendarEntry } from '../../calendar/hooks.ts';
import { setCalendarPreference, type PreferencePatch } from '../../calendar/preferences.ts';
import { NewCalendarButton, useCalendarActions } from './calendars-manage.tsx';

const COLOR_NAMES: Record<EventColorKey, string> = {
  red: 'Red',
  orange: 'Orange',
  amber: 'Amber',
  yellow: 'Yellow',
  lime: 'Lime',
  green: 'Green',
  teal: 'Teal',
  cyan: 'Cyan',
  blue: 'Blue',
  indigo: 'Indigo',
  violet: 'Violet',
  pink: 'Pink',
  gray: 'Gray',
};

function save(entry: CalendarEntry, patch: PreferencePatch) {
  setCalendarPreference(entry, patch).catch(() =>
    toast.error('Couldn’t save', { description: entry.calendar.name }),
  );
}

export function CalendarsSettingsPage() {
  const available = useCalendarAvailable();
  if (!available) {
    return (
      <Notice data-testid="calendar-unavailable" title="Calendar isn’t available here">
        This server doesn’t offer calendar.
      </Notice>
    );
  }
  return <CalendarsCard />;
}

function CalendarsCard() {
  const { entries, ready } = useCalendarEntries();
  // A workspace's Calendars page (several workspaces) links to its own accounts.
  const workspace = useSettingsWorkspace();
  const groups = new Map<string, CalendarEntry[]>();
  for (const entry of entries) {
    const key = entry.mailbox?.id ?? entry.calendar.mailboxId;
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  if (!ready) {
    return (
      <Card>
        <SkeletonRows count={3} className="py-2" />
      </Card>
    );
  }
  if (entries.length === 0) {
    return (
      <Card>
        <SettingsEmpty
          data-testid="calendars-empty"
          action={
            <Button
              size="sm"
              variant="outline"
              nativeButton={false}
              render={<Link {...accountsLink({ workspaceId: workspace })} />}
            >
              Accounts
            </Button>
          }
        >
          No calendars yet. Connect a Google or Microsoft account, or turn calendar on for one.
        </SettingsEmpty>
      </Card>
    );
  }
  return (
    <>
      {[...groups.values()].map((group, index) => (
        <SettingsSection
          key={group[0]!.calendar.mailboxId}
          title={group[0]!.group}
          description={
            index === 0
              ? 'Color, showing a calendar, Notifications, Show in Today and Counts as busy stay in CoPhrase. New calendar, Rename and Delete change it in Google or Outlook.'
              : undefined
          }
          action={<NewCalendarButton mailbox={group[0]!.mailbox} />}
        >
          <Card>
            {group.map((entry) => (
              <CalendarRow key={entry.calendar.id} entry={entry} />
            ))}
          </Card>
        </SettingsSection>
      ))}
    </>
  );
}

function CalendarRow({ entry }: { entry: CalendarEntry }) {
  const ids = useId();
  const { calendar, preference } = entry;
  const notifications = (preference?.notifications ?? 'provider') === 'provider';
  const inToday = preference?.includeInToday ?? true;
  const availability = preference?.useForAvailability ?? calendar.accessRole === 'owner';
  const busyOnly = calendar.accessRole === 'freeBusyReader';
  const actions = useCalendarActions(entry);
  const options: {
    id: string;
    label: string;
    checked: boolean;
    disabled?: boolean;
    patch: (on: boolean) => PreferencePatch;
  }[] = [
    {
      id: 'notifications',
      label: 'Notifications',
      checked: notifications,
      disabled: busyOnly,
      patch: (on) => ({ notifications: on ? 'provider' : 'off' }),
    },
    {
      id: 'today',
      label: 'Show in Today',
      checked: inToday,
      patch: (includeInToday) => ({ includeInToday }),
    },
    {
      id: 'availability',
      label: 'Counts as busy',
      checked: availability,
      patch: (useForAvailability) => ({ useForAvailability }),
    },
  ];
  const meta = [
    entry.visible ? null : 'Hidden',
    calendar.isPrimary ? 'Primary' : null,
    entry.accessLabel,
    calendar.status === 'unavailable' || calendar.status === 'error' ? 'Unavailable' : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <SettingsListRow
      data-testid="calendar-settings-row"
      data-calendar={calendar.id}
      leading={<ColorPicker entry={entry} />}
      title={
        <label htmlFor={`${ids}-visible`} className="truncate">
          {calendar.name}
        </label>
      }
      meta={meta || (entry.writable ? 'You can edit events' : 'Read-only')}
    >
      <Switch
        id={`${ids}-visible`}
        aria-label={`Show ${calendar.name}`}
        data-testid="calendar-visible"
        checked={entry.visible}
        onCheckedChange={(visible) => save(entry, { visible })}
      />
      <SettingsRowMenu label={`Options for ${calendar.name}`}>
        {options.map((option) => (
          <DropdownMenuCheckboxItem
            key={option.id}
            data-testid={`calendar-${option.id}`}
            checked={option.checked}
            disabled={option.disabled}
            onCheckedChange={(on) => save(entry, option.patch(on))}
          >
            {option.label}
          </DropdownMenuCheckboxItem>
        ))}
        {actions.items ? (
          <>
            <DropdownMenuSeparator />
            {actions.items}
          </>
        ) : null}
      </SettingsRowMenu>
      {actions.dialogs}
    </SettingsListRow>
  );
}

function ColorPicker({ entry }: { entry: CalendarEntry }) {
  const chosen = entry.preference?.color ?? null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Color for ${entry.calendar.name}: ${COLOR_NAMES[entry.color]}`}
            data-testid="calendar-color"
            data-color={entry.color}
          />
        }
      >
        <span aria-hidden className={cn('size-3 rounded-full', eventColor(entry.color).solid)} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-52">
        <div role="group" aria-label="Colors" className="grid grid-cols-5 gap-1 p-1">
          {EVENT_COLOR_KEYS.map((key) => (
            <DropdownMenuItem
              key={key}
              aria-label={COLOR_NAMES[key]}
              data-testid={`color-${key}`}
              className="flex size-8 items-center justify-center p-0"
              onClick={() => save(entry, { color: key })}
            >
              <span
                aria-hidden
                className={cn(
                  'flex size-5 items-center justify-center rounded-full',
                  eventColor(key).solid,
                )}
              >
                {chosen === key ? <IconCheck className="size-3.5 text-app" stroke={3} /> : null}
              </span>
            </DropdownMenuItem>
          ))}
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={chosen === null} onClick={() => save(entry, { color: null })}>
          Use the calendar’s own color
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
