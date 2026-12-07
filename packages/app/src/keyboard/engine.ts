// SPDX-License-Identifier: AGPL-3.0-only

// The page's one shortcut engine, selection and palette state, plus the hooks screens use to
// implement actions and mark their scope.
import {
  bindingKeys,
  createThreadSelection,
  describeBinding,
  detectPlatform,
  presetBindings,
  resolveShortcuts,
  ShortcutEngine,
  type ActionHandler,
  type PickerKind,
  type RegisterOptions,
  type ResolvedShortcuts,
  type TriageTarget,
} from '@cophrase/client';
import { defaultUserSetting, type ShortcutActionId, type ShortcutScope } from '@cophrase/contracts';
import { toast, type ShortcutDisplay } from '@cophrase/ui';
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useUserSetting } from '../settings.ts';

export const platform = detectPlatform();

export const engine = new ShortcutEngine({
  platform,
  bindings: presetBindings('cophrase', platform),
  onError: () => toast.error('That action didn’t work. Try again.'),
});

/** Threads picked with `x` or select-all in the list on screen. */
export const selection = createThreadSelection();

/** Display form of a canonical binding. */
export function display(binding: string): ShortcutDisplay {
  return { keys: bindingKeys(binding, platform), label: describeBinding(binding, platform) };
}

const SHORTCUT_DEFAULTS = defaultUserSetting('shortcuts');

/** The synced shortcut setting and its resolution for this platform. */
export function useShortcutSettings() {
  const setting = useUserSetting('shortcuts', SHORTCUT_DEFAULTS);
  const resolved: ResolvedShortcuts = useMemo(
    () => resolveShortcuts(setting.value, platform),
    [setting.value],
  );
  return { ...setting, resolved };
}

/** Re-renders when actions, scopes or bindings change. */
export function useEngineSnapshot(): number {
  return useSyncExternalStore(subscribeVersion, () => version);
}
let version = 0;
const versionListeners = new Set<() => void>();
engine.subscribe(() => {
  version++;
  for (const listener of versionListeners) listener();
});
function subscribeVersion(listener: () => void) {
  versionListeners.add(listener);
  return () => versionListeners.delete(listener);
}

/** The first binding of an action, for buttons and menus that show their shortcut. */
export function useShortcutHint(actionId: ShortcutActionId): ShortcutDisplay | undefined {
  useEngineSnapshot();
  const binding = engine.getBindings()[actionId][0];
  return binding ? display(binding) : undefined;
}

/** Marks a scope as on screen while `active`. */
export function useShortcutScope(scope: ShortcutScope, active = true) {
  useEffect(() => (active ? engine.activateScope(scope) : undefined), [scope, active]);
}

export interface UseActionOptions extends Omit<RegisterOptions, 'enabled'> {
  /** Register at all (false while a screen is not ready). Default true. */
  when?: boolean;
  /** Checked on every keypress and palette render. */
  enabled?: () => boolean;
}

/** Implements an action while the component is mounted; the latest render's handler runs. */
export function useShortcutAction(
  actionId: ShortcutActionId,
  handler: ActionHandler,
  { when = true, enabled, repeatable, allowInOverlay }: UseActionOptions = {},
) {
  const ref = useRef({ handler, enabled });
  ref.current = { handler, enabled };
  const hasEnabled = enabled !== undefined;
  useEffect(() => {
    if (!when) return;
    return engine.register(actionId, (context) => ref.current.handler(context), {
      ...(hasEnabled ? { enabled: () => ref.current.enabled?.() ?? true } : {}),
      ...(repeatable ? { repeatable } : {}),
      ...(allowInOverlay ? { allowInOverlay } : {}),
    });
  }, [actionId, when, hasEnabled, repeatable, allowInOverlay]);
}

/** What triage actions target right now: the innermost list or reader on screen. */
export interface TargetSource {
  scope: 'list' | 'reader';
  target: () => TriageTarget;
}
const targets: TargetSource[] = [];

export function registerTriageTarget(source: TargetSource): () => void {
  targets.push(source);
  engine.refresh();
  return () => {
    const at = targets.indexOf(source);
    if (at >= 0) targets.splice(at, 1);
    engine.refresh();
  };
}

export function currentTriageTarget(): (TriageTarget & { scope: 'list' | 'reader' }) | undefined {
  const source = targets.at(-1);
  return source ? { ...source.target(), scope: source.scope } : undefined;
}

/** Palette open state, so other code (a picker shortcut, a button) can open it. */
export interface PaletteState {
  open: boolean;
  picker?: PickerKind | undefined;
}
let palette: PaletteState = { open: false };
const paletteListeners = new Set<() => void>();

export function setPalette(next: PaletteState) {
  palette = next;
  for (const listener of paletteListeners) listener();
}

/** Opens the palette, optionally straight on a picker (move, label, snooze). */
export function openPalette(picker?: PickerKind) {
  setPalette({ open: true, picker });
}

export function usePaletteState(): PaletteState {
  return useSyncExternalStore(
    (listener) => {
      paletteListeners.add(listener);
      return () => paletteListeners.delete(listener);
    },
    () => palette,
  );
}
