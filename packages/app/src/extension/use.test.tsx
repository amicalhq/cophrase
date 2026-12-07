// SPDX-License-Identifier: AGPL-3.0-only

import { IconChartBar } from '@tabler/icons-react';
import { createRef, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installExtensions, uninstallExtensions } from './install.ts';
import type { AppExtension, ComposerDraft, ReaderThread } from './types.ts';
import {
  ExtensionContentGate,
  ExtensionGate,
  Region,
  useComposerAdditions,
  useReaderAdditions,
  useRowMarks,
  useSidebarSections,
  useWorkspaceMarks,
} from './use.tsx';

afterEach(() => uninstallExtensions());

/** What `hook` returns when called in a rendering component. */
function probe<T>(hook: () => T): T {
  let result: { value: T } | undefined;
  function Probe() {
    result = { value: hook() };
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return result!.value;
}

const html = (node: ReactNode) => renderToStaticMarkup(<>{node}</>);

const thread: ReaderThread = {
  threadId: 'thr_1',
  mailboxId: 'mbx_1',
  mailboxOwnerId: 'usr_1',
};
const composer: ComposerDraft = {
  draft: { id: 'drf_1', threadId: null, mailboxId: 'mbx_1', userId: 'usr_1' },
  session: {} as ComposerDraft['session'],
  state: {} as ComposerDraft['state'],
  rootRef: createRef<HTMLElement>(),
  resend: () => {},
};

describe('with no extension', () => {
  it('renders and returns nothing', () => {
    installExtensions([]);
    expect(html(<Region name="shell.banner" />)).toBe('');
    expect(probe(useSidebarSections)).toEqual([]);
    expect(probe(useWorkspaceMarks)('org_1')).toBeUndefined();
    expect(probe(useRowMarks)('thr_1')).toBeNull();
    expect(probe(() => useReaderAdditions(thread))).toEqual({});
    expect(probe(() => useComposerAdditions(composer))).toEqual({});
  });

  it('returns the same empty values on every render', () => {
    installExtensions([]);
    expect(probe(useSidebarSections)).toBe(probe(useSidebarSections));
    expect(probe(useWorkspaceMarks)).toBe(probe(useWorkspaceMarks));
    expect(probe(useRowMarks)).toBe(probe(useRowMarks));
  });

  it('renders the gates’ children as they are', () => {
    installExtensions([]);
    const child = <p>frame</p>;
    expect(probe(() => ExtensionGate({ children: child }))).toBe(child);
    expect(probe(() => ExtensionContentGate({ children: child }))).toBe(child);
    expect(probe(() => ExtensionContentGate({ skip: true, children: child }))).toBe(child);
  });
});

describe('Region', () => {
  it('renders each extension’s component for the place, in list order, with the props', () => {
    installExtensions([
      {
        id: 'reports',
        regions: { 'settings.workspace': ({ workspaceId }) => <i>{workspaceId}</i> },
      },
      { id: 'other', regions: { 'shell.menu': () => <b>menu</b> } },
      { id: 'sample', regions: { 'settings.workspace': () => <u>sample</u> } },
    ]);
    expect(html(<Region name="settings.workspace" workspaceId="org_1" />)).toBe(
      '<i>org_1</i><u>sample</u>',
    );
    expect(html(<Region name="shell.menu" />)).toBe('<b>menu</b>');
    expect(html(<Region name="shell.banner" />)).toBe('');
  });
});

describe('gates', () => {
  const gate =
    (name: string): AppExtension['gate'] =>
    ({ children }) => <div data-gate={name}>{children}</div>;

  it('nest every gate around the children, the first outermost', () => {
    installExtensions([
      { id: 'outer', gate: gate('outer'), contentGate: gate('content') },
      { id: 'none' },
      { id: 'inner', gate: gate('inner') },
    ]);
    expect(html(<ExtensionGate>frame</ExtensionGate>)).toBe(
      '<div data-gate="outer"><div data-gate="inner">frame</div></div>',
    );
    expect(html(<ExtensionContentGate>page</ExtensionContentGate>)).toBe(
      '<div data-gate="content">page</div>',
    );
    expect(html(<ExtensionContentGate skip>page</ExtensionContentGate>)).toBe('page');
  });

  it('hold back the children when a gate does not render them', () => {
    installExtensions([{ id: 'closed', gate: () => <p>Closed</p> }]);
    expect(html(<ExtensionGate>frame</ExtensionGate>)).toBe('<p>Closed</p>');
  });
});

describe('useSidebarSections', () => {
  it('concatenates every extension’s sections in list order', () => {
    installExtensions([
      { id: 'reports', sidebar: { useSections: () => [{ id: 'reports', label: 'Reports' }] } },
      { id: 'none', sidebar: {} },
      {
        id: 'sample',
        sidebar: {
          useSections: () => [
            { id: 'sample-a', label: 'A' },
            { id: 'sample-b', label: 'B', items: [{ id: 'x', label: 'X', icon: IconChartBar }] },
          ],
        },
      },
    ]);
    expect(probe(useSidebarSections).map((section) => section.id)).toEqual([
      'reports',
      'sample-a',
      'sample-b',
    ]);
  });
});

describe('useWorkspaceMarks', () => {
  it('reads one extension’s marks', () => {
    const lookup = (id: string) => (id === 'org_1' ? { note: 'One' } : undefined);
    installExtensions([{ id: 'reports', sidebar: { useWorkspaceMarks: () => lookup } }]);
    expect(probe(useWorkspaceMarks)('org_1')).toEqual({ note: 'One' });
    expect(probe(useWorkspaceMarks)('org_2')).toBeUndefined();
  });

  it('leaves out a badge that shows nothing, from one extension', () => {
    installExtensions([
      {
        id: 'reports',
        sidebar: {
          useWorkspaceMarks: () => (id) => ({ badge: id === 'org_1' && <b>New</b>, note: 'n' }),
        },
      },
    ]);
    const marks = probe(useWorkspaceMarks);
    expect(html(marks('org_1')?.badge)).toBe('<b>New</b>');
    expect(marks('org_2')).toEqual({ note: 'n' });
  });

  it('takes each field from the first extension that sets it', () => {
    installExtensions([
      {
        id: 'first',
        sidebar: {
          useWorkspaceMarks: () => (id) => (id === 'org_1' ? { badge: 'first badge' } : undefined),
        },
      },
      {
        id: 'second',
        sidebar: {
          useWorkspaceMarks: () => (id) =>
            id === 'org_1'
              ? { badge: 'second badge', note: 'second note', locked: { reason: 'Locked' } }
              : undefined,
        },
      },
      { id: 'third', sidebar: { useWorkspaceMarks: () => () => ({ note: 'third note' }) } },
    ]);
    const marks = probe(useWorkspaceMarks);
    const { badge, ...rest } = marks('org_1')!;
    expect(html(badge)).toBe('first badge');
    expect(rest).toEqual({ note: 'second note', locked: { reason: 'Locked' } });
    expect(marks('org_2')).toEqual({ note: 'third note' });
  });

  it('is undefined when no extension marks the workspace', () => {
    installExtensions([
      { id: 'one', sidebar: { useWorkspaceMarks: () => () => undefined } },
      { id: 'two', sidebar: { useWorkspaceMarks: () => () => undefined } },
    ]);
    expect(probe(useWorkspaceMarks)('org_1')).toBeUndefined();
  });
});

describe('useReaderAdditions', () => {
  it('passes a thread whose mailbox is not known yet', () => {
    const useThread = vi.fn(() => ({}));
    installExtensions([{ id: 'reports', mail: { reader: { useThread } } }]);
    const loading: ReaderThread = {
      threadId: 'thr_1',
      mailboxId: undefined,
      mailboxOwnerId: undefined,
    };
    probe(() => useReaderAdditions(loading));
    expect(useThread).toHaveBeenCalledWith(loading);
  });

  it('gives each extension the thread and returns one extension’s additions', () => {
    const onDone = () => {};
    const useThread = vi.fn(() => ({
      header: 'h',
      timeline: [{ key: 'a', at: '2026-01-01T00:00:00Z', node: 'a' }],
      onDone,
    }));
    installExtensions([{ id: 'reports', mail: { reader: { useThread } } }]);
    const additions = probe(() => useReaderAdditions(thread));
    expect(Object.keys(additions).sort()).toEqual(['header', 'onDone', 'timeline']);
    expect(html(additions.header)).toBe('h');
    expect(additions.onDone).toBe(onDone);
    // Prefixed even from one extension, so no key collides with the reader's own.
    expect(additions.timeline?.map((entry) => entry.key)).toEqual(['reports:a']);
    expect(useThread).toHaveBeenCalledWith(thread);
  });

  it('leaves out what one extension sets to nothing to show', () => {
    installExtensions([
      {
        id: 'reports',
        mail: {
          reader: {
            useThread: () => ({
              header: false,
              footer: '',
              replaceBody: false,
              timeline: [{ key: 'a', at: '2026-01-01T00:00:00Z', node: false }],
            }),
          },
        },
      },
    ]);
    expect(probe(() => useReaderAdditions(thread))).toEqual({});
  });

  it('concatenates header, footer and timeline; replaceBody and onDone: the first wins', () => {
    const firstDone = () => {};
    installExtensions([
      {
        id: 'one',
        mail: {
          reader: {
            useThread: () => ({
              header: <i>one</i>,
              timeline: [{ key: 'a', at: '2026-01-01T00:00:00Z', node: 'a' }],
            }),
          },
        },
      },
      {
        id: 'two',
        mail: {
          reader: {
            useThread: () => ({
              header: <b>two</b>,
              footer: <u>two</u>,
              timeline: [{ key: 'b', at: '2026-01-02T00:00:00Z', node: 'b' }],
              replaceBody: 'body two',
              onDone: firstDone,
            }),
          },
        },
      },
      {
        id: 'three',
        mail: {
          reader: { useThread: () => ({ replaceBody: 'body three', onDone: () => {} }) },
        },
      },
    ]);
    const additions = probe(() => useReaderAdditions(thread));
    expect(html(additions.header)).toBe('<i>one</i><b>two</b>');
    expect(html(additions.footer)).toBe('<u>two</u>');
    expect(additions.timeline?.map((entry) => entry.key)).toEqual(['one:a', 'two:b']);
    expect(html(additions.replaceBody)).toBe('body two');
    expect(additions.onDone).toBe(firstDone);
  });
});

describe('useRowMarks', () => {
  it('concatenates every extension’s marks for a thread, null when none', () => {
    installExtensions([
      {
        id: 'one',
        mail: { rows: { useMarks: () => (id) => (id === 'thr_1' ? <i>one</i> : null) } },
      },
      { id: 'two', mail: { rows: { useMarks: () => () => <b>two</b> } } },
      { id: 'three', mail: { rows: { useMarks: () => () => null } } },
    ]);
    const marks = probe(useRowMarks);
    expect(html(marks('thr_1'))).toBe('<i>one</i><b>two</b>');
    expect(html(marks('thr_2'))).toBe('<b>two</b>');
  });

  it('is null for a thread no extension marks', () => {
    installExtensions([
      { id: 'one', mail: { rows: { useMarks: () => () => null } } },
      { id: 'two', mail: { rows: { useMarks: () => () => undefined } } },
      { id: 'three', mail: { rows: { useMarks: () => () => false } } },
      { id: 'four', mail: { rows: { useMarks: () => () => '' } } },
    ]);
    expect(probe(useRowMarks)('thr_1')).toBeNull();
  });

  it('is null from a single extension that returns nothing to show', () => {
    const marked = new Set(['thr_1']);
    installExtensions([
      {
        id: 'one',
        mail: { rows: { useMarks: () => (id) => marked.has(id) && <i>shared</i> } },
      },
    ]);
    const marks = probe(useRowMarks);
    expect(html(marks('thr_1'))).toBe('<i>shared</i>');
    expect(marks('thr_2')).toBeNull();
  });
});

describe('useComposerAdditions', () => {
  it('gives each extension the draft', () => {
    const useDraft = vi.fn(() => ({}));
    installExtensions([{ id: 'reports', mail: { composer: { useDraft } } }]);
    probe(() => useComposerAdditions(composer));
    expect(useDraft).toHaveBeenCalledWith(composer);
  });

  it('merges by the rules of each field', () => {
    const ask = { label: 'Ask', run: () => Promise.resolve() };
    installExtensions([
      {
        id: 'one',
        mail: {
          composer: {
            useDraft: () => ({
              notice: <i>one</i>,
              sendOptions: (confirmed) => ({ a: 1, shared: 'one', confirmed }),
            }),
          },
        },
      },
      {
        id: 'two',
        mail: {
          composer: {
            useDraft: () => ({
              notice: <b>two</b>,
              banner: <u>two</u>,
              readOnly: true,
              primaryAction: ask,
              sendOptions: () => ({ b: 2, shared: 'two' }),
            }),
          },
        },
      },
      {
        id: 'three',
        mail: {
          composer: {
            useDraft: () => ({
              readOnly: false,
              otherMailbox: true,
              primaryAction: { label: 'Waiting', disabled: true },
              sendOptions: () => undefined,
            }),
          },
        },
      },
    ]);
    const additions = probe(() => useComposerAdditions(composer));
    expect(html(additions.notice)).toBe('<i>one</i><b>two</b>');
    expect(html(additions.banner)).toBe('<u>two</u>');
    expect(additions.readOnly).toBe(true);
    expect(additions.otherMailbox).toBe(true);
    expect(additions.primaryAction?.label).toBe('Ask');
    // On the same key the earlier extension wins.
    expect(additions.sendOptions?.(true)).toEqual({ a: 1, b: 2, shared: 'one', confirmed: true });
  });

  it('leaves out a notice or banner that shows nothing, from one extension', () => {
    installExtensions([
      { id: 'one', mail: { composer: { useDraft: () => ({ notice: false, banner: '' }) } } },
    ]);
    expect(probe(() => useComposerAdditions(composer))).toEqual({});
  });

  it('runs one extension’s primary action and send options', async () => {
    const run = vi.fn(() => Promise.resolve());
    installExtensions([
      {
        id: 'one',
        mail: {
          composer: {
            useDraft: () => ({
              primaryAction: { label: 'Ask', disabled: true, run },
              sendOptions: (confirmed) => ({ confirmed }),
            }),
          },
        },
      },
    ]);
    const additions = probe(() => useComposerAdditions(composer));
    expect(additions.primaryAction).toMatchObject({ label: 'Ask', disabled: true });
    await additions.primaryAction?.run?.();
    expect(run).toHaveBeenCalledOnce();
    expect(additions.sendOptions?.(true)).toEqual({ confirmed: true });
  });

  it('logs a failing primary action or send options with the extension, and passes it on', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    installExtensions([
      {
        id: 'broken',
        mail: {
          composer: {
            useDraft: () => ({
              primaryAction: { label: 'Ask', run: () => Promise.reject(new Error('run')) },
              sendOptions: () => {
                throw new Error('options');
              },
            }),
          },
        },
      },
    ]);
    const additions = probe(() => useComposerAdditions(composer));
    await expect(additions.primaryAction?.run?.()).rejects.toThrow('run');
    expect(() => additions.sendOptions?.(false)).toThrow('options');
    expect(log.mock.calls.map((call): unknown => call[0])).toEqual([
      'Extension "broken" failed in mail.composer.primaryAction; the action did not finish.',
      'Extension "broken" failed in mail.composer.sendOptions; the message is not sent.',
    ]);
    log.mockRestore();
  });

  it('leaves out what no extension sets', () => {
    installExtensions([
      { id: 'one', mail: { composer: { useDraft: () => ({ readOnly: false }) } } },
      { id: 'two', mail: { composer: { useDraft: () => ({ sendOptions: () => undefined }) } } },
    ]);
    const additions = probe(() => useComposerAdditions(composer));
    expect(additions.readOnly).toBeUndefined();
    expect(additions.otherMailbox).toBeUndefined();
    expect(additions.primaryAction).toBeUndefined();
    expect(additions.notice).toBeUndefined();
    expect(additions.sendOptions?.(false)).toBeUndefined();
  });
});
