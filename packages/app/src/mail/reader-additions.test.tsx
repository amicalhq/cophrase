// SPDX-License-Identifier: AGPL-3.0-only

// What the reader takes from extensions. The reader itself needs the mail stores and queries, so
// these cover `useReaderAdditions` with sample extensions.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installExtensions, uninstallExtensions } from '../extension/install.ts';
import type { ReaderAdditions, ReaderThread } from '../extension/types.ts';
import { useReaderAdditions } from '../extension/use.tsx';
import { orderTimeline, type TimelineExtra } from './timeline-order.ts';

afterEach(() => uninstallExtensions());

const thread: ReaderThread = { threadId: 'thr_1', mailboxId: 'mbx_1', mailboxOwnerId: null };

function additionsOf(input: ReaderThread = thread): ReaderAdditions {
  let result: ReaderAdditions | undefined;
  function Probe() {
    result = useReaderAdditions(input);
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return result!;
}

const html = (node: ReactNode) => renderToStaticMarkup(<>{node}</>);

const messages = [
  { id: 'msg_1', internalDate: '2026-01-01T09:00:00Z' },
  { id: 'msg_2', internalDate: '2026-01-01T11:00:00Z' },
];
const note: TimelineExtra = { key: 'note', at: '2026-01-01T10:00:00Z', node: <i>note</i> };

describe('with a sample extension', () => {
  it('passes its header, footer and body through, and places its entry between messages by time', () => {
    const onDone = vi.fn();
    installExtensions([
      {
        id: 'sample',
        mail: {
          reader: {
            useThread: ({ threadId }) => ({
              header: <p>header {threadId}</p>,
              footer: <p>footer</p>,
              timeline: [note],
              replaceBody: <p>in place of the messages</p>,
              replaceThread: <p>in place of the thread</p>,
              onDone,
            }),
          },
        },
      },
    ]);
    const additions = additionsOf();
    expect(html(additions.header)).toBe('<p>header thr_1</p>');
    expect(html(additions.footer)).toBe('<p>footer</p>');
    expect(html(additions.replaceBody)).toBe('<p>in place of the messages</p>');
    expect(html(additions.replaceThread)).toBe('<p>in place of the thread</p>');

    const order = orderTimeline(messages, additions.timeline ?? [], false);
    expect(
      order.before.map((item) => (item.kind === 'message' ? item.message.id : item.extra.key)),
    ).toEqual(['msg_1', 'sample:note', 'msg_2']);

    additions.onDone?.();
    expect(onDone).toHaveBeenCalledOnce();
  });

  it('calls the hook once per render with the open thread', () => {
    const useThread = vi.fn(() => ({}));
    installExtensions([{ id: 'sample', mail: { reader: { useThread } } }]);
    additionsOf();
    expect(useThread).toHaveBeenCalledOnce();
    expect(useThread).toHaveBeenCalledWith(thread);
  });
});

describe('with no extension', () => {
  it('adds nothing: no entries, no Done, no header or footer', () => {
    installExtensions([]);
    const additions = additionsOf();
    expect(additions).toEqual({});
    expect(html(additions.header)).toBe('');
    expect(html(additions.footer)).toBe('');
  });
});
