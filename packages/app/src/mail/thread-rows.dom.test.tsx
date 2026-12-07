// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment jsdom
// Marks extensions add to list rows: read once per list by the provider, shown beside a row's
// own marks, and a context value that stays the same when nothing changed.
import type { ThreadSummary } from '@cophrase/contracts';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const resolver = () => null;
vi.mock('../avatars/avatars.tsx', () => ({
  useAvatarResolver: () => resolver,
  threadBrandAllowed: () => false,
}));
vi.mock('./store.ts', () => ({
  mailStore: () => ({ systemLabels: () => ({ systemOf: () => undefined }) }),
}));
vi.mock('@cophrase/ui', async (original) => ({
  ...(await original<object>()),
  useTheme: () => ({ density: 'default' }),
}));

const { installExtensions, uninstallExtensions } = await import('../extension/install.ts');
const { ThreadRowsProvider, useThreadRows } = await import('./thread-rows.tsx');
const { ThreadRow } = await import('./thread-row.tsx');

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  uninstallExtensions();
});

function render(node: ReactNode) {
  act(() => root.render(node));
}

function summary(id: ThreadSummary['id']): ThreadSummary {
  return {
    id,
    mailboxId: 'mbx_1',
    subject: `Subject ${id}`,
    participants: [{ name: 'Sam', email: 'sam@example.com' }],
    snippet: 'Hello',
    lastMessageAt: '2026-01-01T10:00:00Z',
    sortAt: '2026-01-01T10:00:00Z',
    messageCount: 1,
    unreadCount: 0,
    starred: false,
    hasAttachments: false,
    labelIds: [],
  } as unknown as ThreadSummary;
}

function List({ ids }: { ids: ThreadSummary['id'][] }) {
  return (
    <ThreadRowsProvider>
      {ids.map((id, index) => (
        <ThreadRow
          key={id}
          thread={summary(id)}
          mailbox={undefined}
          showMailbox={false}
          myAddresses={new Set()}
          selected={false}
          onOpen={() => {}}
          index={index}
          setSize={ids.length}
          now={new Date('2026-01-02T00:00:00Z')}
        />
      ))}
    </ThreadRowsProvider>
  );
}

const row = (id: string) => container.querySelector(`[data-thread="${id}"]`)!;

describe('with a sample extension', () => {
  it('renders its mark for the threads it marks, reading marks once per list', () => {
    const useMarks = vi.fn(
      () => (threadId: string) =>
        threadId === 'thr_1' ? <span data-testid="sample-mark" /> : null,
    );
    installExtensions([{ id: 'sample', mail: { rows: { useMarks } } }]);
    render(<List ids={['thr_1', 'thr_2', 'thr_3']} />);
    expect(row('thr_1').querySelector('[data-testid="sample-mark"]')).not.toBeNull();
    expect(row('thr_2').querySelector('[data-testid="sample-mark"]')).toBeNull();
    expect(row('thr_3').querySelector('[data-testid="sample-mark"]')).toBeNull();
    expect(useMarks).toHaveBeenCalledOnce();
  });
});

describe('with no extension', () => {
  it('renders a row as an extension that marks nothing leaves it', () => {
    // Generated element ids differ between mounts; the rest of the markup must not.
    const markup = () => container.innerHTML.replaceAll(/_r_\w+_/g, '_r_');
    installExtensions([]);
    render(<List ids={['thr_1']} />);
    const withNone = markup();
    expect(row('thr_1').querySelector('svg')).toBeNull();
    act(() => root.unmount());
    uninstallExtensions();

    root = createRoot(container);
    installExtensions([{ id: 'sample', mail: { rows: { useMarks: () => () => null } } }]);
    render(<List ids={['thr_1']} />);
    expect(markup()).toBe(withNone);
  });

  it('keeps the shared value the same across renders', () => {
    installExtensions([]);
    const seen: unknown[] = [];
    function Probe() {
      seen.push(useThreadRows());
      return null;
    }
    render(
      <ThreadRowsProvider>
        <Probe />
      </ThreadRowsProvider>,
    );
    render(
      <ThreadRowsProvider>
        <Probe />
      </ThreadRowsProvider>,
    );
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(seen[1]);
  });
});
