// SPDX-License-Identifier: AGPL-3.0-only

// The shortcut engine: turns key events into actions. Handlers are registered per action by
// whichever part of the app implements it; scopes say which parts are on screen.
import {
  SHORTCUT_ACTION_IDS,
  SHORTCUT_ACTIONS,
  type ShortcutActionId,
  type ShortcutScope,
} from '@cophrase/contracts';
import {
  firstChord,
  hasCommandModifier,
  type KeyboardPlatform,
  type ResolvedBindings,
} from './bindings.ts';

/** The parts of a `KeyboardEvent` the engine reads. */
export interface KeyEventLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  target?: unknown;
  defaultPrevented?: boolean;
  preventDefault(): void;
}

/**
 * Where a key event happened. In a text field only ⌘/Ctrl combos of global and compose actions
 * fire; in an
 * overlay such as a dialog or menu only actions registered with `allowInOverlay` fire; on a
 * button or link, Enter and Space keep their own meaning.
 */
export interface TargetInfo {
  text: boolean;
  overlay: boolean;
  interactive: boolean;
}

const NO_TARGET: TargetInfo = { text: false, overlay: false, interactive: false };

interface ElementLike {
  tagName?: string;
  isContentEditable?: boolean;
  type?: string;
  closest?: (selector: string) => unknown;
  getAttribute?: (name: string) => string | null;
}

const TEXT_INPUT_TYPES = new Set([
  'text',
  'search',
  'email',
  'url',
  'tel',
  'password',
  'number',
  'date',
  'datetime-local',
  'month',
  'time',
  'week',
]);
const OVERLAY_SELECTOR =
  '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[role="combobox"],[data-shortcuts-overlay]';
const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'option',
]);

/** Classifies a DOM event target without depending on DOM globals. */
export function classifyTarget(target: unknown): TargetInfo {
  if (!target || typeof target !== 'object') return NO_TARGET;
  const el = target as ElementLike;
  const tag = el.tagName?.toUpperCase();
  const text =
    el.isContentEditable === true ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    (tag === 'INPUT' && TEXT_INPUT_TYPES.has((el.type ?? 'text').toLowerCase()));
  const overlay = typeof el.closest === 'function' && Boolean(el.closest(OVERLAY_SELECTOR));
  const role = el.getAttribute?.('role');
  const interactive =
    tag === 'BUTTON' ||
    tag === 'A' ||
    tag === 'SUMMARY' ||
    tag === 'INPUT' ||
    (role !== null && role !== undefined && INTERACTIVE_ROLES.has(role));
  return { text, overlay, interactive };
}

const MODIFIER_KEYS = new Set([
  'Shift',
  'Control',
  'Alt',
  'AltGraph',
  'Meta',
  'OS',
  'Super',
  'Hyper',
  'Fn',
  'FnLock',
  'CapsLock',
  'NumLock',
  'ScrollLock',
]);
const NAMED: Record<string, string> = {
  Enter: 'enter',
  Escape: 'escape',
  Esc: 'escape',
  Tab: 'tab',
  ' ': 'space',
  Spacebar: 'space',
  Backspace: 'backspace',
  Delete: 'delete',
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  Up: 'up',
  Down: 'down',
  Left: 'left',
  Right: 'right',
  Home: 'home',
  End: 'end',
  PageUp: 'pageup',
  PageDown: 'pagedown',
};

function keyFromCode(code: string | undefined): string | null {
  const letter = /^Key([A-Z])$/.exec(code ?? '');
  if (letter) return letter[1]!.toLowerCase();
  const digit = /^Digit(\d)$/.exec(code ?? '');
  return digit ? digit[1]! : null;
}

/**
 * The canonical chord for a key event (`mod+k`, `shift+i`, `?`), or null for a lone modifier,
 * a dead key or a key the grammar has no name for. Reads `event.key`, so symbols follow the
 * keyboard layout; letters fall back to the physical key on layouts without Latin letters
 * and when Option/Alt turned the letter into another character.
 */
export function chordFromEvent(event: KeyEventLike, platform: KeyboardPlatform): string | null {
  const raw = event.key;
  if (!raw || MODIFIER_KEYS.has(raw)) return null;
  let key: string | null;
  if (NAMED[raw]) key = NAMED[raw];
  else if (/^F([1-9]|1[0-2])$/.test(raw)) key = raw.toLowerCase();
  else if (raw.length === 1 && raw >= '!' && raw <= '~') key = raw.toLowerCase();
  else key = keyFromCode(event.code);
  if (!key) return null;

  const mod = platform === 'mac' ? event.metaKey : event.ctrlKey;
  const ctrl = platform === 'mac' && event.ctrlKey;
  const meta = platform === 'other' && event.metaKey;
  // Symbols carry Shift in the character itself (`?`, `#`); letters and named keys keep it.
  const shift = event.shiftKey && (/^[a-z]$/.test(key) || key.length > 1);
  const parts: string[] = [];
  if (mod) parts.push('mod');
  if (ctrl) parts.push('ctrl');
  if (event.altKey) parts.push('alt');
  if (shift) parts.push('shift');
  if (meta) parts.push('meta');
  parts.push(key);
  return parts.join('+');
}

export type ActionSource = 'keyboard' | 'palette' | 'pointer';

export interface ActionContext {
  actionId: ShortcutActionId;
  source: ActionSource;
}

export type ActionHandler = (context: ActionContext) => void | Promise<void>;

export interface RegisterOptions {
  /** Checked before every run; a disabled action neither fires nor shows in the palette. */
  enabled?: () => boolean;
  /** Fire again while the key is held (list movement). Default false. */
  repeatable?: boolean;
  /** Fire while focus is in a dialog or menu (the palette toggle). Default false. */
  allowInOverlay?: boolean;
}

interface Registration {
  handler: ActionHandler;
  options: RegisterOptions;
}

export interface ShortcutEngineOptions {
  platform: KeyboardPlatform;
  bindings: ResolvedBindings;
  /** How long the second key of a sequence (`g i`) may take. Default 1500 ms. */
  sequenceTimeoutMs?: number;
  now?: () => number;
  classify?: (target: unknown) => TargetInfo;
  onError?: (error: unknown, actionId: ShortcutActionId) => void;
}

/** Innermost first: a reader binding beats a list binding on the same keys. */
const SCOPE_PRIORITY: readonly ShortcutScope[] = [
  'compose',
  'reader',
  'list',
  'home',
  'calendar',
  'global',
];

export class ShortcutEngine {
  readonly platform: KeyboardPlatform;
  private bindings: ResolvedBindings;
  private byBinding = new Map<string, ShortcutActionId[]>();
  private byPrefix = new Map<string, ShortcutActionId[]>();
  private readonly registrations = new Map<ShortcutActionId, Registration[]>();
  private readonly scopes = new Map<ShortcutScope, number>([['global', 1]]);
  private readonly listeners = new Set<() => void>();
  private suspended = 0;
  private pending: { chord: string; at: number } | null = null;
  private readonly timeout: number;
  private readonly now: () => number;
  private readonly classify: (target: unknown) => TargetInfo;
  private readonly onError: (error: unknown, actionId: ShortcutActionId) => void;

  constructor(options: ShortcutEngineOptions) {
    this.platform = options.platform;
    this.bindings = options.bindings;
    this.timeout = options.sequenceTimeoutMs ?? 1500;
    this.now = options.now ?? (() => Date.now());
    this.classify = options.classify ?? classifyTarget;
    this.onError = options.onError ?? (() => {});
    this.index();
  }

  getBindings(): ResolvedBindings {
    return this.bindings;
  }

  setBindings(bindings: ResolvedBindings) {
    this.bindings = bindings;
    this.pending = null;
    this.index();
    this.emit();
  }

  /** Marks a scope as on screen; returns the function that undoes it. Nested calls count. */
  activateScope(scope: ShortcutScope): () => void {
    this.scopes.set(scope, (this.scopes.get(scope) ?? 0) + 1);
    this.emit();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const count = (this.scopes.get(scope) ?? 1) - 1;
      if (count > 0) this.scopes.set(scope, count);
      else this.scopes.delete(scope);
      this.emit();
    };
  }

  isScopeActive(scope: ShortcutScope): boolean {
    return (this.scopes.get(scope) ?? 0) > 0;
  }

  /**
   * Implements an action. The latest registration wins until it is removed, so a nested
   * screen can take over an action from the shell. Returns the unregister function.
   */
  register(actionId: ShortcutActionId, handler: ActionHandler, options: RegisterOptions = {}) {
    const entry: Registration = { handler, options };
    const list = this.registrations.get(actionId) ?? [];
    list.push(entry);
    this.registrations.set(actionId, list);
    this.emit();
    return () => {
      const current = this.registrations.get(actionId);
      const at = current?.indexOf(entry) ?? -1;
      if (!current || at < 0) return;
      current.splice(at, 1);
      if (current.length === 0) this.registrations.delete(actionId);
      this.emit();
    };
  }

  /** Stops all shortcuts (while recording a new binding); returns the resume function. */
  suspend(): () => void {
    this.suspended++;
    this.pending = null;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.suspended--;
    };
  }

  /** The first key of a sequence that is waiting for its second, if any. */
  pendingChord(): string | null {
    if (this.pending && this.now() - this.pending.at > this.timeout) this.pending = null;
    return this.pending?.chord ?? null;
  }

  /** An implemented, enabled action whose scope is on screen. */
  isAvailable(actionId: ShortcutActionId): boolean {
    return this.activeRegistration(actionId) !== undefined;
  }

  /** Every available action, in contract order. */
  availableActions(): ShortcutActionId[] {
    return SHORTCUT_ACTION_IDS.filter((id) => this.isAvailable(id));
  }

  /** Runs an action as the palette or a button would. Returns whether it ran. */
  run(actionId: ShortcutActionId, source: ActionSource = 'palette'): boolean {
    const registration = this.activeRegistration(actionId);
    if (!registration) return false;
    this.fire(actionId, registration, source);
    return true;
  }

  /** Calls `listener` when registrations, scopes or bindings change. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Re-evaluates `enabled` checks for subscribers (call when outside state changes). */
  refresh() {
    this.emit();
  }

  /** Handles a keydown; returns true (and prevents the default) when a shortcut consumed it. */
  handleKeyDown(event: KeyEventLike): boolean {
    if (this.suspended > 0 || event.defaultPrevented) return false;
    // Keys pressed while an input method composes text belong to the composition.
    if (event.isComposing || event.keyCode === 229) return false;
    const chord = chordFromEvent(event, this.platform);
    if (!chord) return false;
    const target = this.classify(event.target);
    const repeat = event.repeat === true;

    const pending = this.pendingChord();
    if (pending) {
      this.pending = null;
      const action = this.match(`${pending} ${chord}`, target, repeat);
      if (action) return this.consume(event, action);
    }

    const single = this.match(chord, target, repeat);
    if (single) return this.consume(event, single);

    if (!repeat && this.startsSequence(chord, target)) {
      this.pending = { chord, at: this.now() };
      event.preventDefault();
      return true;
    }
    return false;
  }

  private consume(event: KeyEventLike, [actionId, registration, fire]: Match): boolean {
    event.preventDefault();
    if (fire) this.fire(actionId, registration, 'keyboard');
    return true;
  }

  private fire(actionId: ShortcutActionId, registration: Registration, source: ActionSource) {
    try {
      const result = registration.handler({ actionId, source });
      if (result) result.catch((error: unknown) => this.onError(error, actionId));
    } catch (error) {
      this.onError(error, actionId);
    }
  }

  private activeRegistration(actionId: ShortcutActionId): Registration | undefined {
    const list = this.registrations.get(actionId);
    const top = list?.at(-1);
    if (!top) return undefined;
    if (!SHORTCUT_ACTIONS[actionId].some((scope) => this.isScopeActive(scope))) return undefined;
    if (top.options.enabled && !top.options.enabled()) return undefined;
    return top;
  }

  private permitted(
    actionId: ShortcutActionId,
    binding: string,
    target: TargetInfo,
    registration: Registration,
  ): boolean {
    if (target.text) {
      // Typing: only ⌘/Ctrl combos, of global actions and of the composer's own actions.
      if (!hasCommandModifier(binding)) return false;
      const scopes: readonly ShortcutScope[] = SHORTCUT_ACTIONS[actionId];
      if (!scopes.includes('global') && !scopes.includes('compose')) return false;
    }
    if (target.overlay && !registration.options.allowInOverlay) return false;
    if (target.interactive && (binding === 'enter' || binding === 'space')) return false;
    return true;
  }

  private rank(actionId: ShortcutActionId): number {
    const scopes: readonly ShortcutScope[] = SHORTCUT_ACTIONS[actionId];
    const index = SCOPE_PRIORITY.findIndex(
      (scope) => scopes.includes(scope) && this.isScopeActive(scope),
    );
    return index < 0 ? SCOPE_PRIORITY.length : index;
  }

  /** The action a binding triggers here; `fire` is false for a held key that does not repeat. */
  private match(binding: string, target: TargetInfo, repeat: boolean): Match | null {
    const candidates = this.byBinding.get(binding);
    if (!candidates) return null;
    let best: Match | null = null;
    let bestRank = Infinity;
    for (const actionId of candidates) {
      const registration = this.activeRegistration(actionId);
      if (!registration || !this.permitted(actionId, binding, target, registration)) continue;
      const rank = this.rank(actionId);
      if (rank < bestRank) {
        best = [actionId, registration, !repeat || registration.options.repeatable === true];
        bestRank = rank;
      }
    }
    return best;
  }

  private startsSequence(chord: string, target: TargetInfo): boolean {
    const candidates = this.byPrefix.get(chord);
    if (!candidates) return false;
    return candidates.some((actionId) => {
      const registration = this.activeRegistration(actionId);
      return registration !== undefined && this.permitted(actionId, chord, target, registration);
    });
  }

  private index() {
    this.byBinding = new Map();
    this.byPrefix = new Map();
    for (const actionId of SHORTCUT_ACTION_IDS) {
      for (const binding of this.bindings[actionId] ?? []) {
        push(this.byBinding, binding, actionId);
        if (binding.includes(' ')) push(this.byPrefix, firstChord(binding), actionId);
      }
    }
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }
}

type Match = [ShortcutActionId, Registration, boolean];

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list) {
    if (!list.includes(value)) list.push(value);
  } else map.set(key, [value]);
}
