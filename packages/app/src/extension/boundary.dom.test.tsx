// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment jsdom
import { act, Component, createRef, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installExtensions, uninstallExtensions } from './install.ts';
import type { ComposerDraft } from './types.ts';
import {
  ExtensionGate,
  Region,
  useComposerAdditions,
  useReaderAdditions,
  useRowMarks,
  useSidebarSections,
  useWorkspaceMarks,
} from './use.tsx';

let container: HTMLDivElement;
let root: Root;
let log: { mock: { calls: unknown[][] } };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  uninstallExtensions();
  vi.restoreAllMocks();
});

function render(node: ReactNode) {
  act(() => root.render(node));
}

/** Messages the extension boundaries logged (React's own error logs are left out). */
function extensionLogs(): string[] {
  return log.mock.calls
    .map((call) => call[0])
    .filter((message): message is string => typeof message === 'string')
    .filter((message) => message.startsWith('Extension "'));
}

function Broken(): ReactNode {
  throw new Error('broken extension');
}

/** Catches what reaches it, as the router's error screens do. */
class Catch extends Component<{ children: ReactNode }, { error: string | null }> {
  override state = { error: null as string | null };
  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  override render() {
    return this.state.error ? <p>app error: {this.state.error}</p> : this.props.children;
  }
}

describe('Region error boundary', () => {
  it('leaves out a failing extension, keeps the others in order, and logs once', () => {
    installExtensions([
      { id: 'before', regions: { 'shell.banner': () => <i>before</i> } },
      { id: 'broken', regions: { 'shell.banner': Broken } },
      { id: 'after', regions: { 'shell.banner': () => <b>after</b> } },
    ]);
    render(<Region name="shell.banner" />);
    expect(container.innerHTML).toBe('<i>before</i><b>after</b>');
    expect(extensionLogs()).toEqual([
      'Extension "broken" failed in shell.banner; it is left out there.',
    ]);

    // A second region with the same failure does not log again.
    act(() =>
      root.render(
        <div>
          <Region name="shell.banner" />
          <Region name="shell.banner" />
        </div>,
      ),
    );
    expect(container.innerHTML).toBe(
      '<div><i>before</i><b>after</b><i>before</i><b>after</b></div>',
    );
    expect(extensionLogs()).toHaveLength(1);
  });
});

describe('gate error boundary', () => {
  it('renders nothing for a gate that throws, and logs it', () => {
    installExtensions([{ id: 'broken', gate: Broken }]);
    render(
      <Catch>
        <ExtensionGate>frame</ExtensionGate>
      </Catch>,
    );
    expect(container.innerHTML).toBe('');
    expect(extensionLogs()).toEqual(['Extension "broken" failed in gate; the app stays closed.']);
  });

  it('passes an error of the gated frame on to the app’s boundary, unlogged', () => {
    installExtensions([
      { id: 'outer', gate: ({ children }) => <section>{children}</section> },
      { id: 'inner', gate: ({ children }) => <article>{children}</article> },
    ]);
    render(
      <Catch>
        <ExtensionGate>
          <Broken />
        </ExtensionGate>
      </Catch>,
    );
    expect(container.innerHTML).toBe('<p>app error: broken extension</p>');
    expect(extensionLogs()).toEqual([]);
  });
});

describe('extension nodes', () => {
  const thread = { threadId: 'thr_1', mailboxId: 'mbx_1', mailboxOwnerId: 'usr_1' } as const;
  const draft: ComposerDraft = {
    draft: { id: 'drf_1', threadId: null, mailboxId: 'mbx_1', userId: 'usr_1' },
    session: {} as ComposerDraft['session'],
    state: {} as ComposerDraft['state'],
    rootRef: createRef<HTMLElement>(),
    resend: () => {},
  };

  function Screen() {
    const reader = useReaderAdditions(thread);
    const composer = useComposerAdditions(draft);
    const marks = useRowMarks();
    const badge = useWorkspaceMarks()('org_1')?.badge;
    const sections = useSidebarSections();
    return (
      <>
        <header>{reader.header}</header>
        <ol>
          {reader.timeline?.map((entry) => (
            <li key={entry.key}>{entry.node}</li>
          ))}
        </ol>
        <main>{reader.replaceBody}</main>
        <footer>{reader.footer}</footer>
        <aside>
          {composer.notice}
          {composer.banner}
        </aside>
        <p>{marks('thr_1')}</p>
        <s>{badge}</s>
        <nav>{sections.map((section) => section.content)}</nav>
      </>
    );
  }

  it('leave out the node that throws, keep the other extension’s, and log once each', () => {
    const reader = { header: <Broken />, footer: <Broken />, replaceBody: <Broken /> };
    installExtensions([
      {
        id: 'broken',
        mail: {
          reader: {
            useThread: () => ({
              ...reader,
              timeline: [{ key: 'a', at: '2026-01-01T00:00:00Z', node: <Broken /> }],
            }),
          },
          composer: { useDraft: () => ({ notice: <Broken />, banner: <Broken /> }) },
          rows: { useMarks: () => () => <Broken /> },
        },
        sidebar: {
          useWorkspaceMarks: () => () => ({ badge: <Broken /> }),
          useSections: () => [{ id: 'broken', content: <Broken /> }],
        },
      },
      {
        id: 'fine',
        mail: {
          reader: { useThread: () => ({ header: 'h', footer: 'f' }) },
          composer: { useDraft: () => ({ notice: 'n' }) },
          rows: { useMarks: () => () => 'm' },
        },
        sidebar: { useSections: () => [{ id: 'fine', content: 'c' }] },
      },
    ]);
    render(<Screen />);
    render(<Screen />);
    expect(container.innerHTML).toBe(
      '<header>h</header><ol><li></li></ol><main></main><footer>f</footer>' +
        '<aside>n</aside><p>m</p><s></s><nav>c</nav>',
    );
    const leftOut = (place: string) =>
      `Extension "broken" failed in ${place}; it is left out there.`;
    expect(extensionLogs()).toEqual([
      leftOut('mail.reader.header'),
      leftOut('mail.reader.timeline'),
      // A body that fails keeps the messages hidden.
      'Extension "broken" failed in mail.reader.replaceBody; the messages stay hidden, replaced by nothing.',
      leftOut('mail.reader.footer'),
      leftOut('mail.composer.notice'),
      leftOut('mail.composer.banner'),
      leftOut('mail.rows.marks'),
      leftOut('sidebar.workspaceMark.badge'),
      leftOut('sidebar.section.content'),
    ]);
  });

  it('render with no boundary and no wrapper when nothing is installed', () => {
    installExtensions([]);
    render(<Screen />);
    expect(container.innerHTML).toBe(
      '<header></header><ol></ol><main></main><footer></footer><aside></aside><p></p><s></s><nav></nav>',
    );
  });
});
