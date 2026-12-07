// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment jsdom
// The merged results of several extensions stay the same objects across renders while no
// extension's additions change, so screens can use them in effect and memo dependencies.
import { act, createRef, useEffect, type ReactElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installExtensions, uninstallExtensions } from './install.ts';
import type { ComposerAdditions, ComposerDraft, ReaderAdditions, ReaderThread } from './types.ts';
import { useComposerAdditions, useReaderAdditions } from './use.tsx';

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

const thread: ReaderThread = { threadId: 'thr_1', mailboxId: 'mbx_1', mailboxOwnerId: 'usr_1' };
const composer: ComposerDraft = {
  draft: { id: 'drf_1', threadId: null, mailboxId: 'mbx_1', userId: 'usr_1' },
  session: {} as ComposerDraft['session'],
  state: {} as ComposerDraft['state'],
  rootRef: createRef<HTMLElement>(),
  resend: () => {},
};

// Stable values an extension's hook would keep (memoized, or module constants).
const header = <i>header</i>;
const timeline = [{ key: 'a', at: '2026-01-01T00:00:00Z', node: 'a' }];
const onDone = () => {};
const notice = <b>notice</b>;
const sendOptions = () => ({ a: 1 });
let changingNote = 'first';

describe('merged additions', () => {
  it('stay the same objects across renders while the parts do not change', () => {
    installExtensions([
      {
        id: 'one',
        mail: {
          // A new object on each render, with the same fields.
          reader: { useThread: () => ({ header, timeline }) },
          composer: { useDraft: () => ({ notice, sendOptions }) },
        },
      },
      {
        id: 'two',
        mail: {
          reader: { useThread: () => ({ footer: changingNote, onDone }) },
          composer: { useDraft: () => ({ readOnly: true, banner: changingNote }) },
        },
      },
    ]);
    const reader: ReaderAdditions[] = [];
    const composed: ComposerAdditions[] = [];
    function User({ tick }: { tick: number }) {
      reader.push(useReaderAdditions(thread));
      composed.push(useComposerAdditions(composer));
      return <span>{tick}</span>;
    }
    act(() => root.render(<User tick={1} />));
    act(() => root.render(<User tick={2} />));
    act(() => root.render(<User tick={3} />));
    expect(reader).toHaveLength(3);
    expect(reader[1]).toBe(reader[0]);
    expect(reader[2]).toBe(reader[0]);
    expect(reader[0]!.timeline?.map(({ key, at }) => ({ key, at }))).toEqual([
      { key: 'one:a', at: timeline[0]!.at },
    ]);
    expect(composed[1]).toBe(composed[0]);
    expect(composed[2]).toBe(composed[0]);
    expect(composed[0]!.sendOptions).toBe(composed[2]!.sendOptions);

    // A changed field makes a new merge.
    changingNote = 'second';
    act(() => root.render(<User tick={4} />));
    expect(reader[3]).not.toBe(reader[0]);
    expect(childrenOf(reader[3]!.footer)).toEqual(['second']);
    expect(composed[3]).not.toBe(composed[0]);
    expect(childrenOf(composed[3]!.banner)).toEqual(['second']);
  });

  it("keep the first extension's node mounted when a second one's node appears", () => {
    let secondShows = false;
    let mounts = 0;
    function Header() {
      useEffect(() => {
        mounts += 1;
      }, []);
      return <i data-testid="first-header">first</i>;
    }
    const first = <Header />;
    installExtensions([
      { id: 'one', mail: { reader: { useThread: () => ({ header: first }) } } },
      {
        id: 'two',
        mail: { reader: { useThread: () => ({ header: secondShows ? 'second' : null }) } },
      },
    ]);
    function Reader({ tick }: { tick: number }) {
      // Among siblings, as a screen places it.
      return (
        <div data-tick={tick}>
          {useReaderAdditions(thread).header}
          <span>!</span>
        </div>
      );
    }
    act(() => root.render(<Reader tick={1} />));
    const element = container.querySelector('[data-testid="first-header"]');
    secondShows = true;
    act(() => root.render(<Reader tick={2} />));
    expect(container.textContent).toBe('firstsecond!');
    secondShows = false;
    act(() => root.render(<Reader tick={3} />));
    expect(container.textContent).toBe('first!');
    expect(mounts).toBe(1);
    expect(container.querySelector('[data-testid="first-header"]')).toBe(element);
  });
});

/** The children of each extension's boundary in a merged node. */
function childrenOf(node: ReactNode): ReactNode[] {
  return (node as ReactElement<{ children: ReactNode }>[]).map((part) => part.props.children);
}
