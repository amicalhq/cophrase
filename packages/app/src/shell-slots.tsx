// SPDX-License-Identifier: AGPL-3.0-only

// Named shell slots that later features fill without restructuring the shell: `tray` (the bottom
// tray of minimized drafts and AI conversations) and `panels` (floating panels that open above
// the tray, such as an expanded draft or conversation). Any component under the shell route
// puts content into a slot with `useShellSlot`; `ShellSlotOutlet` renders a slot (the tray's in
// the tray strip, the panels' over the frame), and nothing while it is empty.
import {
  Fragment,
  createContext,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react';

export type ShellSlotName = 'panels' | 'tray';

interface SlotRegistry {
  set(slot: ShellSlotName, key: string, node: ReactNode): void;
  remove(slot: ShellSlotName, key: string): void;
  get(slot: ShellSlotName): readonly ReactNode[];
  subscribe: (listener: () => void) => () => void;
}

const EMPTY: readonly ReactNode[] = [];

function createSlotRegistry(): SlotRegistry {
  const slots = new Map<ShellSlotName, Map<string, ReactNode>>();
  const snapshots = new Map<ShellSlotName, readonly ReactNode[]>();
  const listeners = new Set<() => void>();
  const changed = (slot: ShellSlotName) => {
    const entries = slots.get(slot);
    snapshots.set(
      slot,
      entries && entries.size > 0
        ? [...entries].map(([key, node]) => <Fragment key={key}>{node}</Fragment>)
        : EMPTY,
    );
    for (const listener of listeners) listener();
  };
  return {
    set(slot, key, node) {
      const entries = slots.get(slot) ?? new Map<string, ReactNode>();
      entries.set(key, node);
      slots.set(slot, entries);
      changed(slot);
    },
    remove(slot, key) {
      if (slots.get(slot)?.delete(key)) changed(slot);
    },
    get: (slot) => snapshots.get(slot) ?? EMPTY,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const SlotContext = createContext<SlotRegistry | null>(null);

export function ShellSlotsProvider({ children }: { children: ReactNode }) {
  const registry = useMemo(createSlotRegistry, []);
  return <SlotContext.Provider value={registry}>{children}</SlotContext.Provider>;
}

/**
 * Shows `node` in a shell slot while the calling component is mounted (in mount order).
 * Outside the shell route there is no slot, and the call does nothing.
 */
export function useShellSlot(slot: ShellSlotName, node: ReactNode): void {
  const registry = useContext(SlotContext);
  const key = useId();
  useLayoutEffect(() => {
    if (!registry) return;
    if (node == null || node === false) registry.remove(slot, key);
    else registry.set(slot, key, node);
  }, [registry, slot, key, node]);
  useLayoutEffect(() => {
    if (!registry) return;
    return () => registry.remove(slot, key);
  }, [registry, slot, key]);
}

function useSlotContent(slot: ShellSlotName): readonly ReactNode[] {
  const registry = useContext(SlotContext);
  return useSyncExternalStore(
    registry ? registry.subscribe : noopSubscribe,
    () => (registry ? registry.get(slot) : EMPTY),
    () => EMPTY,
  );
}

const noopSubscribe = () => () => {};

/** One slot's content (the shell puts `tray` in the tray strip); nothing while it is empty. */
export function ShellSlotOutlet({ name }: { name: ShellSlotName }) {
  const content = useSlotContent(name);
  return content.length > 0 ? <div data-slot={`shell-${name}`}>{content}</div> : null;
}

/** The shell's panel region (the tray slot renders inside the tray strip). */
export function ShellSlots() {
  return <ShellSlotOutlet name="panels" />;
}
