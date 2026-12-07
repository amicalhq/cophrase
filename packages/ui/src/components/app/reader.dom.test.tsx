// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MessageItem } from './reader.tsx';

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
});

const item = (props: { draft?: boolean; expanded: boolean }) => (
  <MessageItem
    fromName="Me Myself"
    fromEmail="me@example.test"
    time="9:00"
    snippet="Half-written reply"
    {...props}
  />
);
const message = () => container.querySelector<HTMLElement>('[data-slot="message"]')!;
const draftMark = () => container.querySelector('[data-slot="message-draft"]');

describe('MessageItem', () => {
  it('says Draft in place of the sender on a collapsed draft', () => {
    act(() => root.render(item({ draft: true, expanded: false })));
    expect(message().hasAttribute('data-draft')).toBe(true);
    const button = message().querySelector('button')!;
    expect(button.textContent).toContain('Draft');
    expect(button.textContent).not.toContain('Me Myself');
  });

  it('marks an expanded draft beside the sender', () => {
    act(() => root.render(item({ draft: true, expanded: true })));
    expect(message().hasAttribute('data-draft')).toBe(true);
    expect(draftMark()?.textContent).toBe('Draft');
    expect(message().textContent).toContain('Me Myself');
  });

  it('shows the sender with no Draft mark on a sent message', () => {
    act(() => root.render(item({ expanded: false })));
    expect(message().hasAttribute('data-draft')).toBe(false);
    expect(message().textContent).toContain('Me Myself');
    expect(message().textContent).not.toContain('Draft');
    act(() => root.render(item({ expanded: true })));
    expect(draftMark()).toBeNull();
  });
});
