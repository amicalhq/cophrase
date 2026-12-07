// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment jsdom
import { defaultTheme } from '@cophrase/theme';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  bodyColors,
  MessageBodyFrame,
  type BodyDocumentOptions,
  type BodyLookState,
} from './message-body-frame.tsx';

/**
 * The frame's lifecycle in a DOM. jsdom does not render `srcdoc`, so the test plays the browser:
 * `load` puts the measure frame's current srcdoc into its document and fires `load`.
 */

const options: BodyDocumentOptions = {
  colors: bodyColors(defaultTheme),
  imageSources: [],
  allowRemoteImages: false,
};

let container: HTMLDivElement;
let root: Root;
let looks: BodyLookState[];
/** Every srcdoc the visible frame was ever given. */
let shown: string[];
let observer: MutationObserver;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  looks = [];
  shown = [];
});

afterEach(() => {
  observer?.disconnect();
  act(() => root.unmount());
  container.remove();
});

const visible = () =>
  container.querySelector<HTMLIFrameElement>('[data-testid="message-body-frame"]')!;
const measureFrame = () =>
  container.querySelector<HTMLIFrameElement>('[data-testid="message-body-measure"]')!;
const look = () => container.querySelector<HTMLElement>('[data-slot=message-body]')!.dataset.look;

function show(html: string) {
  act(() =>
    root.render(
      <MessageBodyFrame
        html={html}
        title="Message"
        options={options}
        scheme="dark"
        contrastBudgetMs={5000}
        onLookChange={(state) => looks.push(state)}
      />,
    ),
  );
  if (!observer) {
    observer = new MutationObserver(() => {
      const value = visible().getAttribute('srcdoc');
      if (value) shown.push(value);
    });
  }
  observer.observe(visible(), { attributes: true, attributeFilter: ['srcdoc'] });
}

/** What a browser does when the measure frame finishes loading its srcdoc. */
function load() {
  const frame = measureFrame();
  const doc = frame.contentDocument!;
  const parsed = new DOMParser().parseFromString(frame.getAttribute('srcdoc')!, 'text/html');
  act(() => {
    doc.replaceChild(doc.importNode(parsed.documentElement, true), doc.documentElement);
    frame.dispatchEvent(new Event('load'));
  });
}

/** The measure frame's document from an earlier srcdoc, as after a change before its load. */
function measuredDocument(): string {
  return measureFrame().contentDocument!.body.getAttribute('data-frame') ?? '';
}

describe('MessageBodyFrame lifecycle', () => {
  it('keeps the visible frame empty while the dark candidate is checked', () => {
    show('<p>Hello there</p>');
    expect(look()).toBe('dark');
    expect(visible().hasAttribute('srcdoc')).toBe(false);
    expect(measureFrame().getAttribute('srcdoc')).toContain('data-look="dark"');

    load();
    expect(look()).toBe('dark');
    expect(visible().getAttribute('srcdoc')).toContain('data-look="dark"');
    expect(looks.at(-1)).toEqual({ look: 'dark', canShowDark: true });
  });

  it('never paints a candidate that fails: the visible frame gets paper only', () => {
    show('<p style="color:#333333">Dark ink</p>');
    expect(visible().hasAttribute('srcdoc')).toBe(false);

    load();
    expect(look()).toBe('paper');
    expect(visible().getAttribute('srcdoc')).toContain('data-look="paper"');
    expect(shown.some((doc) => doc.includes('data-look="dark"'))).toBe(false);
    expect(looks.at(-1)).toEqual({ look: 'paper', canShowDark: false });
  });

  it('does not verify the previous document after a srcdoc change on a mounted frame', () => {
    show('<p>First body</p>');
    load();
    const first = measuredDocument();
    expect(look()).toBe('dark');

    // New content whose dark rendering fails, while the frame still holds the first document.
    show('<p style="color:#333333">Second body</p>');
    expect(measuredDocument()).toBe(first);
    expect(look()).toBe('dark');
    expect(visible().hasAttribute('srcdoc')).toBe(false);
    expect(looks.at(-1)).toEqual({ look: 'dark', canShowDark: false });

    load();
    expect(measuredDocument()).not.toBe(first);
    expect(look()).toBe('paper');
    expect(
      shown
        .filter((doc) => doc.includes('Second body'))
        .every((doc) => !doc.includes('data-look="dark"')),
    ).toBe(true);
  });
});
