// SPDX-License-Identifier: AGPL-3.0-only

import { defaultUserSetting, type UserSettingValue, type WallpaperRef } from '@cophrase/contracts';
import {
  Button,
  Card,
  CardContent,
  CardRow,
  cn,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SettingsSection,
  Switch,
  ToggleGroup,
  ToggleGroupItem,
  useTheme,
  WALLPAPERS,
  wallpaperBackground,
  type Wallpaper,
} from '@cophrase/ui';
import { IconCheck, IconPlus, IconX } from '@tabler/icons-react';
import { useId, useMemo, useState } from 'react';
import { useHome } from '../../home/home-context.tsx';
import { useUserSetting } from '../../settings.ts';

type HomeSetting = UserSettingValue<'home'>;

const DEFAULT_HOME = defaultUserSetting('home');
const INACTIVITY_CHOICES = [5, 10, 15, 30, 60, 120].map((minutes) => ({
  value: String(minutes),
  label: minutes < 60 ? `${minutes} minutes` : minutes === 60 ? '1 hour' : `${minutes / 60} hours`,
}));
const MAX_TIMES = 12;

function deviceZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function timeZones(current: string): string[] {
  const zones = new Set<string>(
    typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [],
  );
  zones.add('UTC');
  zones.add(current);
  zones.add(deviceZone());
  return [...zones].sort();
}

/** Sorted, deduplicated `HH:MM` times. */
export function normalizeTimes(times: readonly string[]): string[] {
  return [...new Set(times.filter((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)))].sort();
}

function sameRef(a: WallpaperRef, b: Wallpaper): boolean {
  return a.kind === b.kind && a.id === b.id;
}

function WallpaperPicker({
  value,
  onChange,
}: {
  value: WallpaperRef;
  onChange: (ref: WallpaperRef) => void;
}) {
  const { mode } = useTheme();
  return (
    <div
      role="radiogroup"
      aria-label="Wallpaper"
      className="grid grid-cols-2 gap-2.5 sm:grid-cols-3"
      data-testid="wallpaper-picker"
    >
      {WALLPAPERS.map((wallpaper) => {
        const selected = sameRef(value, wallpaper);
        return (
          <button
            key={`${wallpaper.kind}:${wallpaper.id}`}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={wallpaper.name}
            title={
              wallpaper.kind === 'bundled'
                ? `${wallpaper.name}: ${wallpaper.credit.author}, ${wallpaper.credit.license}`
                : wallpaper.name
            }
            data-testid="wallpaper-option"
            data-wallpaper={`${wallpaper.kind}:${wallpaper.id}`}
            onClick={() => onChange({ kind: wallpaper.kind, id: wallpaper.id })}
            className={cn(
              'group relative aspect-wallpaper overflow-hidden rounded-md border text-left outline-none',
              'focus-visible:ring-3 focus-visible:ring-ring/50',
              selected
                ? 'border-brand ring-2 ring-brand'
                : 'border-border hover:border-border-strong',
            )}
            style={
              wallpaper.kind === 'generated'
                ? { background: wallpaperBackground(wallpaper, mode) }
                : { backgroundColor: wallpaper.color }
            }
          >
            {wallpaper.kind === 'bundled' ? (
              <img
                src={wallpaper.thumb}
                alt=""
                loading="lazy"
                decoding="async"
                className="absolute inset-0 size-full object-cover"
              />
            ) : null}
            <span className="absolute inset-x-0 bottom-0 bg-linear-to-t from-black/60 to-transparent px-2 pt-4 pb-1.5 text-xs font-medium text-white">
              {wallpaper.name}
            </span>
            {selected ? (
              <span className="absolute top-1.5 right-1.5 flex size-5 items-center justify-center rounded-full bg-primary text-primary-foreground">
                <IconCheck className="size-3.5" stroke={2.5} aria-hidden />
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

function CheckInTimes({
  home,
  save,
}: {
  home: HomeSetting;
  save: (checkIns: HomeSetting['checkIns']) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState('12:00');
  const zones = useMemo(() => timeZones(home.checkIns.timeZone), [home.checkIns.timeZone]);
  const times = home.checkIns.times;
  const setTimes = (next: string[]) => save({ ...home.checkIns, times: normalizeTimes(next) });

  return (
    <>
      <CardRow label="Times" description={`Up to ${MAX_TIMES} a day.`} data-testid="check-in-times">
        <ul className="flex max-w-72 flex-wrap justify-end gap-1.5" aria-label="Check-in times">
          {times.map((time) => (
            <li
              key={time}
              className="flex h-6 items-center gap-0.5 rounded-md bg-hover ps-2 text-ui text-fg tabular-nums"
              data-testid="check-in-time"
            >
              {time}
              <Button
                size="icon-xs"
                variant="ghost"
                className="text-fg-tertiary hover:bg-transparent hover:text-fg"
                aria-label={`Remove ${time}`}
                onClick={() => setTimes(times.filter((t) => t !== time))}
              >
                <IconX aria-hidden />
              </Button>
            </li>
          ))}
          {times.length === 0 ? (
            <li className="text-ui text-fg-tertiary">None yet, so nothing is held.</li>
          ) : null}
        </ul>
      </CardRow>
      <CardRow label="Add a time" htmlFor={`${id}-time`}>
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (times.length < MAX_TIMES) setTimes([...times, draft]);
          }}
        >
          <Input
            id={`${id}-time`}
            type="time"
            aria-label="New check-in time"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            className="h-7 w-32"
            required
          />
          <Button type="submit" size="sm" variant="outline" disabled={times.length >= MAX_TIMES}>
            <IconPlus aria-hidden />
            Add time
          </Button>
        </form>
      </CardRow>
      <CardRow label="Time zone" htmlFor={`${id}-zone`}>
        <Select
          value={home.checkIns.timeZone}
          onValueChange={(zone) => {
            if (typeof zone === 'string') save({ ...home.checkIns, timeZone: zone });
          }}
        >
          <SelectTrigger
            id={`${id}-zone`}
            size="sm"
            className="w-56 max-w-full"
            aria-label="Time zone"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {zones.map((zone) => (
              <SelectItem key={zone} value={zone}>
                {zone}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </CardRow>
    </>
  );
}

export function HomeSettingsPage() {
  const { value: home, patch } = useUserSetting('home', DEFAULT_HOME);
  const homeScreen = useHome();
  const save = (next: Partial<HomeSetting>) => void patch(next).catch(() => {});
  const ids = useId();

  return (
    <>
      <SettingsSection
        title="Home screen"
        description="A calm screen with the time, your next check-in and what is waiting."
      >
        <Card>
          <CardRow
            label="Show on launch"
            description="Open Home instead of the Inbox when CoPhrase starts."
            htmlFor={`${ids}-launch`}
          >
            <Switch
              id={`${ids}-launch`}
              checked={home.showOnLaunch}
              onCheckedChange={(checked) => save({ showOnLaunch: checked })}
            />
          </CardRow>
          <CardRow
            label="Show after a break"
            description="Home returns when you come back after this long away."
            htmlFor={`${ids}-idle`}
          >
            {home.inactivityMinutes !== null ? (
              <Select
                items={INACTIVITY_CHOICES}
                value={String(home.inactivityMinutes)}
                onValueChange={(minutes) => save({ inactivityMinutes: Number(minutes) })}
              >
                <SelectTrigger size="sm" className="w-28" aria-label="Idle minutes">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {INACTIVITY_CHOICES.map((choice) => (
                    <SelectItem key={choice.value} value={choice.value}>
                      {choice.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}
            <Switch
              id={`${ids}-idle`}
              checked={home.inactivityMinutes !== null}
              onCheckedChange={(checked) => save({ inactivityMinutes: checked ? 15 : null })}
            />
          </CardRow>
          <CardRow label="Clock" description="12-hour, 24-hour or your system’s format.">
            <ToggleGroup
              aria-label="Clock"
              variant="segmented"
              size="sm"
              value={[home.clock]}
              onValueChange={(value: string[]) => {
                const next = value[0] as HomeSetting['clock'] | undefined;
                if (next) save({ clock: next });
              }}
            >
              <ToggleGroupItem value="system">System</ToggleGroupItem>
              <ToggleGroupItem value="12h">12-hour</ToggleGroupItem>
              <ToggleGroupItem value="24h">24-hour</ToggleGroupItem>
            </ToggleGroup>
          </CardRow>
          <CardRow label="Preview" description="See Home with these settings.">
            <Button size="sm" variant="outline" onClick={() => homeScreen.show('manual')}>
              Show Home now
            </Button>
          </CardRow>
        </Card>
      </SettingsSection>

      <SettingsSection
        title="Check-ins"
        description="New mail waits out of the Inbox until the next check-in. VIPs always come through."
      >
        <Card>
          <CardRow label="Hold mail until check-ins" htmlFor={`${ids}-checkins`}>
            <Switch
              id={`${ids}-checkins`}
              checked={home.checkIns.enabled}
              onCheckedChange={(enabled) => {
                // A schedule never saved still has the default zone: use this device's.
                const timeZone =
                  enabled && home.checkIns.timeZone === DEFAULT_HOME.checkIns.timeZone
                    ? deviceZone()
                    : home.checkIns.timeZone;
                save({ checkIns: { ...home.checkIns, enabled, timeZone } });
              }}
            />
          </CardRow>
          <CheckInTimes home={home} save={(checkIns) => save({ checkIns })} />
          <CardRow label="Waiting preview" description="Which waiting mail Home lists, or none.">
            <ToggleGroup
              aria-label="Waiting preview"
              variant="segmented"
              size="sm"
              value={[home.preview]}
              onValueChange={(value: string[]) => {
                const next = value[0] as HomeSetting['preview'] | undefined;
                if (next) save({ preview: next });
              }}
            >
              <ToggleGroupItem value="all">All</ToggleGroupItem>
              <ToggleGroupItem value="people">People</ToggleGroupItem>
              <ToggleGroupItem value="vip">VIPs</ToggleGroupItem>
              <ToggleGroupItem value="off">Off</ToggleGroupItem>
            </ToggleGroup>
          </CardRow>
        </Card>
      </SettingsSection>

      <SettingsSection
        title="Wallpaper"
        description="Bundled with CoPhrase, so nothing is downloaded. Hover a photo for its credit."
      >
        <Card size="sm">
          <CardContent>
            <WallpaperPicker value={home.wallpaper} onChange={(wallpaper) => save({ wallpaper })} />
          </CardContent>
        </Card>
      </SettingsSection>
    </>
  );
}
