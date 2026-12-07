// SPDX-License-Identifier: AGPL-3.0-only

import {
  ACTION_GROUPS,
  ACTION_INFO,
  chordFromEvent,
  conflictsFor,
  PRESET_LABELS,
  withOverride,
  type ShortcutsValue,
} from '@cophrase/client';
import {
  SHORTCUT_ACTION_IDS,
  SHORTCUT_PRESETS,
  type ShortcutActionId,
  type ShortcutPreset,
} from '@cophrase/contracts';
import {
  Button,
  Card,
  CardRow,
  cn,
  SettingsSection,
  ShortcutKeys,
  toast,
  ToggleGroup,
  ToggleGroupItem,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@cophrase/ui';
import { IconAlertTriangle, IconPlus, IconRotate, IconX } from '@tabler/icons-react';
import { useEffect, useRef, useState } from 'react';
import { display, engine, platform, useShortcutSettings } from '../../keyboard/engine.ts';

/** How long a recorder waits for the second key of a sequence. */
const SEQUENCE_WAIT_MS = 900;

/**
 * Records one binding from the keyboard: a chord, or two keys in a row for a sequence. Escape
 * cancels. Shortcuts are paused meanwhile so the keys only go here.
 */
function useRecorder(onDone: (binding: string | null) => void) {
  const [recording, setRecording] = useState(false);
  const [first, setFirst] = useState<string | null>(null);
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    if (!recording) return;
    const resume = engine.suspend();
    let pending: string | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (binding: string | null) => {
      clearTimeout(timer);
      setRecording(false);
      setFirst(null);
      done.current(binding);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      const chord = chordFromEvent(event, platform);
      if (!chord) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (chord === 'escape') return finish(null);
      if (pending !== null) return finish(`${pending} ${chord}`);
      // Chords with modifiers and named keys stand alone; a letter or symbol may start a sequence.
      if (chord.length > 1) return finish(chord);
      pending = chord;
      setFirst(chord);
      timer = setTimeout(() => finish(pending), SEQUENCE_WAIT_MS);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown, true);
      resume();
    };
  }, [recording]);
  return { recording, first, start: () => setRecording(true), cancel: () => setRecording(false) };
}

interface Pending {
  actionId: ShortcutActionId;
  /** The binding being replaced, or null when adding. */
  replacing: string | null;
  binding: string;
  conflicts: ShortcutActionId[];
}

function titles(ids: readonly ShortcutActionId[]) {
  return ids.map((id) => `“${ACTION_INFO[id].title}”`).join(' and ');
}

function ActionRow({
  actionId,
  bindings,
  overridden,
  conflicted,
  pending,
  onRecorded,
  onRemove,
  onReset,
  onResolve,
}: {
  actionId: ShortcutActionId;
  bindings: readonly string[];
  overridden: boolean;
  conflicted: readonly ShortcutActionId[];
  pending: Pending | null;
  onRecorded: (replacing: string | null, binding: string) => void;
  onRemove: (binding: string) => void;
  onReset: () => void;
  onResolve: (take: boolean) => void;
}) {
  const title = ACTION_INFO[actionId].title;
  const [target, setTarget] = useState<string | null>(null);
  const recorder = useRecorder((binding) => {
    if (binding) onRecorded(target, binding);
  });
  const record = (replacing: string | null) => {
    setTarget(replacing);
    recorder.start();
  };
  const live = recorder.recording
    ? recorder.first
      ? `${display(recorder.first).label} then…`
      : 'Press keys…'
    : '';
  return (
    <div
      data-testid="shortcut-row"
      data-action={actionId}
      data-slot="card-row"
      className="flex min-h-11 flex-col gap-1.5 px-(--card-spacing) py-2 not-last:border-b not-last:border-border sm:flex-row sm:items-center sm:justify-between sm:gap-6"
    >
      <div className="min-w-0">
        <div className="text-ui text-fg">{title}</div>
        {conflicted.length > 0 ? (
          <div className="flex items-center gap-1 text-xs text-destructive">
            <IconAlertTriangle className="size-3.5" stroke={1.75} />
            Same keys as {titles(conflicted)}
          </div>
        ) : null}
        {pending ? (
          <div
            role="alert"
            className="mt-1 flex flex-wrap items-center gap-2 text-xs text-fg-secondary"
          >
            <span>
              <ShortcutKeys shortcut={display(pending.binding)} /> is used by{' '}
              {titles(pending.conflicts)}.
            </span>
            <Button size="xs" variant="outline" onClick={() => onResolve(true)}>
              Use here instead
            </Button>
            <Button size="xs" variant="ghost" onClick={() => onResolve(false)}>
              Cancel
            </Button>
          </div>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-1 sm:justify-end">
        {bindings.map((binding) => {
          const shortcut = display(binding);
          const active = recorder.recording && target === binding;
          return (
            <span
              key={binding}
              className={cn(
                'group/chip inline-flex items-center rounded-md transition-colors duration-(--cp-duration-fast) hover:bg-hover',
                active && 'bg-hover ring-2 ring-ring',
              )}
            >
              <Button
                variant="ghost"
                size="xs"
                className="px-1.5 hover:bg-transparent"
                aria-label={`Change ${shortcut.label} for ${title}`}
                onClick={() => record(binding)}
              >
                {active ? live : <ShortcutKeys shortcut={shortcut} />}
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                className="-ms-1 text-fg-tertiary opacity-0 group-focus-within/chip:opacity-100 group-hover/chip:opacity-100 hover:bg-transparent hover:text-fg pointer-coarse:opacity-100"
                aria-label={`Remove ${shortcut.label} from ${title}`}
                onClick={() => onRemove(binding)}
              >
                <IconX />
              </Button>
            </span>
          );
        })}
        {bindings.length === 0 && !recorder.recording ? (
          <span className="px-1.5 text-xs text-fg-faint">Not set</span>
        ) : null}
        {recorder.recording && target === null ? (
          <Button
            variant="ghost"
            size="xs"
            className="bg-hover ring-2 ring-ring"
            aria-label={`Add shortcut for ${title}`}
            onClick={() => recorder.cancel()}
          >
            {live}
          </Button>
        ) : (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="text-fg-tertiary hover:text-fg"
                  aria-label={`Add shortcut for ${title}`}
                  onClick={() => record(null)}
                />
              }
            >
              <IconPlus />
            </TooltipTrigger>
            <TooltipContent>Add a shortcut</TooltipContent>
          </Tooltip>
        )}
        {overridden ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="text-fg-tertiary hover:text-fg"
                  aria-label={`Reset ${title} to the preset`}
                  onClick={onReset}
                />
              }
            >
              <IconRotate />
            </TooltipTrigger>
            <TooltipContent>Reset to the preset</TooltipContent>
          </Tooltip>
        ) : null}
        <span aria-live="polite" className="sr-only">
          {live}
        </span>
      </div>
    </div>
  );
}

export function ShortcutsPage() {
  const { value, resolved, patch } = useShortcutSettings();
  const [pending, setPending] = useState<Pending | null>(null);

  const save = (overrides: ShortcutsValue['overrides']) =>
    patch({ overrides: overrides as typeof value.overrides }).catch(() =>
      toast.error('Couldn’t save the shortcut. Try again.'),
    );

  const nextList = (actionId: ShortcutActionId, replacing: string | null, binding: string) => {
    const current = resolved.bindings[actionId];
    const list = replacing
      ? current.map((b) => (b === replacing ? binding : b))
      : [...current, binding];
    return list.filter((b, i) => list.indexOf(b) === i);
  };

  const onRecorded = (actionId: ShortcutActionId, replacing: string | null, binding: string) => {
    const others = replacing
      ? {
          ...resolved.bindings,
          [actionId]: resolved.bindings[actionId].filter((b) => b !== replacing),
        }
      : resolved.bindings;
    const conflicts = conflictsFor(actionId, binding, others);
    if (conflicts.length > 0) {
      setPending({ actionId, replacing, binding, conflicts });
      return;
    }
    setPending(null);
    void save(withOverride(value, actionId, nextList(actionId, replacing, binding), platform));
  };

  const onResolve = (take: boolean) => {
    const current = pending;
    setPending(null);
    if (!take || !current) return;
    let next: ShortcutsValue = value;
    for (const other of current.conflicts) {
      const kept = resolved.bindings[other].filter(
        (b) =>
          conflictsFor(current.actionId, current.binding, {
            ...resolved.bindings,
            [other]: [b],
          }).indexOf(other) < 0,
      );
      next = { ...next, overrides: withOverride(next, other, kept, platform) };
    }
    next = {
      ...next,
      overrides: withOverride(
        next,
        current.actionId,
        nextList(current.actionId, current.replacing, current.binding),
        platform,
      ),
    };
    void save(next.overrides);
  };

  const conflictsOf = (actionId: ShortcutActionId) =>
    resolved.conflicts
      .filter((c) => c.actions.includes(actionId))
      .map((c) => (c.actions[0] === actionId ? c.actions[1] : c.actions[0]));

  return (
    <>
      <SettingsSection title="Preset">
        <Card>
          <CardRow label="Start from" description="Your changes stay when you switch presets.">
            <ToggleGroup
              aria-label="Shortcut preset"
              variant="segmented"
              size="sm"
              value={[value.preset]}
              onValueChange={(next: string[]) => {
                const preset = next[0] as ShortcutPreset | undefined;
                if (preset)
                  void patch({ preset }).catch(() => toast.error('Couldn’t switch presets.'));
              }}
            >
              {SHORTCUT_PRESETS.map((preset) => (
                <ToggleGroupItem key={preset} value={preset}>
                  {PRESET_LABELS[preset]}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </CardRow>
          <CardRow
            label="Changes"
            description={
              resolved.overridden.size > 0
                ? `${resolved.overridden.size} ${resolved.overridden.size === 1 ? 'action differs' : 'actions differ'} from the preset.`
                : 'Every key matches the preset.'
            }
          >
            <Button
              variant="outline"
              size="sm"
              disabled={resolved.overridden.size === 0}
              onClick={() => void save({})}
            >
              Reset all
            </Button>
          </CardRow>
        </Card>
      </SettingsSection>
      {ACTION_GROUPS.map((group) => (
        <SettingsSection key={group} title={group}>
          <Card>
            {SHORTCUT_ACTION_IDS.filter((id) => ACTION_INFO[id].group === group).map((id) => (
              <ActionRow
                key={id}
                actionId={id}
                bindings={resolved.bindings[id]}
                overridden={resolved.overridden.has(id)}
                conflicted={conflictsOf(id)}
                pending={pending?.actionId === id ? pending : null}
                onRecorded={(replacing, binding) => onRecorded(id, replacing, binding)}
                onRemove={(binding) =>
                  void save(
                    withOverride(
                      value,
                      id,
                      resolved.bindings[id].filter((b) => b !== binding),
                      platform,
                    ),
                  )
                }
                onReset={() => {
                  const overrides = { ...value.overrides };
                  delete overrides[id];
                  void save(overrides);
                }}
                onResolve={onResolve}
              />
            ))}
          </Card>
        </SettingsSection>
      ))}
    </>
  );
}
