// SPDX-License-Identifier: AGPL-3.0-only

import type { Id } from '@cophrase/ids';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPickerHost, setPickerHost, subscribePickerHost, type PickerHost } from './pickers.ts';
import { createThreadSelection } from './selection.ts';
import {
  canDispatchTriage,
  dispatchTriage,
  isTriageAction,
  setTriageDispatcher,
  subscribeTriageDispatcher,
  type TriageContext,
} from './triage.ts';

const thread = 'thr_1' as Id<'thr'>;
const context = (threadIds: Id<'thr'>[] = [thread]): TriageContext => ({
  threadIds,
  fromSelection: false,
  source: 'keyboard',
  scope: 'list',
});

describe('triage dispatcher', () => {
  let remove = () => {};
  afterEach(() => remove());

  it('does nothing until a dispatcher is installed', () => {
    expect(canDispatchTriage('thread.done', context())).toBe(false);
    expect(dispatchTriage('thread.done', context())).toBe(false);
  });

  it('forwards actions with their target and honours canDispatch', () => {
    const dispatch = vi.fn();
    const listener = vi.fn();
    const off = subscribeTriageDispatcher(listener);
    remove = setTriageDispatcher({
      dispatch,
      canDispatch: (actionId) => actionId !== 'thread.spam',
    });
    expect(listener).toHaveBeenCalledTimes(1);
    void dispatchTriage('thread.done', context());
    expect(dispatch).toHaveBeenCalledWith('thread.done', context());
    expect(dispatchTriage('thread.spam', context())).toBe(false);
    // Thread actions need a target; undo does not.
    expect(canDispatchTriage('thread.star', context([]))).toBe(false);
    expect(canDispatchTriage('undo', { ...context([]), scope: 'global' })).toBe(true);
    remove();
    expect(listener).toHaveBeenCalledTimes(2);
    off();
  });

  it('knows which actions are triage', () => {
    expect(isTriageAction('thread.move')).toBe(true);
    expect(isTriageAction('undo')).toBe(true);
    expect(isTriageAction('list.next')).toBe(false);
    expect(isTriageAction('thread.unsubscribe')).toBe(false);
  });
});

describe('picker host', () => {
  it('installs, notifies and removes only itself', () => {
    const host: PickerHost = { title: () => 'Move to', options: () => [], choose: () => {} };
    const listener = vi.fn();
    const off = subscribePickerHost(listener);
    const remove = setPickerHost(host);
    expect(getPickerHost()).toBe(host);
    const other: PickerHost = { ...host };
    const removeOther = setPickerHost(other);
    remove();
    expect(getPickerHost()).toBe(other);
    removeOther();
    expect(getPickerHost()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(3);
    off();
  });
});

describe('thread selection', () => {
  it('toggles, replaces and clears with stable snapshots', () => {
    const selection = createThreadSelection();
    const listener = vi.fn();
    selection.subscribe(listener);
    const empty = selection.get();
    expect(selection.get()).toBe(empty);
    selection.toggle(thread);
    expect(selection.has(thread)).toBe(true);
    selection.toggle(thread);
    expect(selection.get().size).toBe(0);
    selection.set(['thr_2', 'thr_3']);
    expect(selection.get().size).toBe(2);
    selection.clear();
    selection.clear();
    expect(listener).toHaveBeenCalledTimes(4);
  });
});
