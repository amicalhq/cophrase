// SPDX-License-Identifier: AGPL-3.0-only

import { checkContrast, classifyBody } from '@cophrase/sanitize/frame';
import { DARK_MODE_FIXTURES, fixtureFragment } from '@cophrase/sanitize/testing/dark-mode';
import { contrastRatio, defaultTheme } from '@cophrase/theme';
import { JSDOM } from 'jsdom';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  BODY_MIN_CONTRAST,
  BodyLookToggle,
  bodyColors,
  bodyDocument,
  chooseLook,
  MessageBodyFrame,
  type BodyDocumentOptions,
} from './message-body-frame.tsx';

const options: BodyDocumentOptions = {
  colors: bodyColors(defaultTheme),
  imageSources: ['https://mail.example.test'],
  allowRemoteImages: false,
};
const { light, dark } = defaultTheme.colors;

describe('bodyColors', () => {
  it('dark text and links read at 4.5:1 on the dark reader surfaces', () => {
    const c = options.colors.dark;
    expect(c.background).toBe('transparent');
    for (const surface of [dark.surfaceApp, dark.surfacePanel]) {
      expect(contrastRatio(c.text, surface)).toBeGreaterThanOrEqual(BODY_MIN_CONTRAST);
      expect(contrastRatio(c.link, surface)).toBeGreaterThanOrEqual(BODY_MIN_CONTRAST);
    }
  });

  it('paper and light text read on their own backgrounds', () => {
    for (const look of ['light', 'paper'] as const) {
      const c = options.colors[look];
      expect(contrastRatio(c.text, c.background)).toBeGreaterThanOrEqual(BODY_MIN_CONTRAST);
      expect(contrastRatio(c.link, c.background)).toBeGreaterThanOrEqual(BODY_MIN_CONTRAST);
    }
    // Paper in a dark reader is softer than pure white.
    expect(options.colors.paper.background).toBe(light.surfaceSidebar);
  });

  it('falls back to a lighter link when the accent is too dark', () => {
    const theme = {
      ...defaultTheme,
      colors: { ...defaultTheme.colors, dark: { ...dark, accent: 'oklch(0.3 0.1 277)' } },
    };
    expect(bodyColors(theme).dark.link).toBe(dark.focus);
  });
});

describe('chooseLook', () => {
  const base = {
    scheme: 'dark',
    original: false,
    adaptation: 'neutral',
    contrastOk: true,
  } as const;

  it('is light whenever the app is light', () => {
    expect(chooseLook({ ...base, scheme: 'light' })).toBe('light');
    expect(chooseLook({ ...base, scheme: 'light', adaptation: 'styled' })).toBe('light');
  });

  it('shows clean and adaptive mail dark, pending or passed', () => {
    expect(chooseLook(base)).toBe('dark');
    expect(chooseLook({ ...base, contrastOk: undefined })).toBe('dark');
    expect(chooseLook({ ...base, adaptation: 'adaptive' })).toBe('dark');
  });

  it('keeps styled mail, failed contrast and the original on paper', () => {
    expect(chooseLook({ ...base, adaptation: 'styled' })).toBe('paper');
    expect(chooseLook({ ...base, contrastOk: false })).toBe('paper');
    expect(chooseLook({ ...base, original: true })).toBe('paper');
  });
});

describe('bodyDocument', () => {
  it('pins the scheme of each look and keeps the CSP', () => {
    const darkDoc = bodyDocument('<p>x</p>', 'dark', options);
    expect(darkDoc).toContain('<meta name="color-scheme" content="dark">');
    expect(darkDoc).toContain(`color:${dark.textPrimary}`);
    expect(darkDoc).toContain("script-src 'none'; img-src data: https://mail.example.test;");
    const paper = bodyDocument('<p>x</p>', 'paper', options);
    expect(paper).toContain('<meta name="color-scheme" content="light">');
    expect(paper).toContain(`background:${light.surfaceSidebar}`);
    expect(bodyDocument('', 'light', { ...options, allowRemoteImages: true })).toContain(
      'img-src data: https://mail.example.test https:;',
    );
  });

  // The reader's verdict, run on the default theme's real colors over both dark surfaces.
  describe.each([
    ['app surface', dark.surfaceApp],
    ['panel surface', dark.surfacePanel],
  ])('fixtures on the %s', (_name, surface) => {
    it.each(DARK_MODE_FIXTURES.map((f) => [f.id, f] as const))('%s', (_id, fixture) => {
      const html = fixtureFragment(fixture);
      const parsed = new JSDOM(html).window.document;
      const doc = new JSDOM(bodyDocument(html, 'dark', options)).window.document;
      const report = checkContrast(doc, { backdrop: surface, budgetMs: 5000 });
      const look = chooseLook({
        scheme: 'dark',
        original: false,
        adaptation: classifyBody(parsed),
        contrastOk: report.ok,
      });
      // jsdom ignores media queries, so mail with its own dark styles is checked in the browser.
      if (fixture.id !== 'adaptive') expect(look).toBe(fixture.expected);
      if (look === 'dark') expect(report.lowest).toBeGreaterThanOrEqual(BODY_MIN_CONTRAST);
    });
  });
});

describe('MessageBodyFrame', () => {
  it('pins both frames to the look’s scheme and keeps the sandbox', () => {
    const html = renderToStaticMarkup(
      <MessageBodyFrame html="<p>Hi</p>" title="Message" options={options} />,
    );
    expect(html).toContain('data-look="light"');
    expect(html.match(/style="[^"]*color-scheme:light/g)).toHaveLength(2);
    expect(html).toContain('sandbox="allow-popups allow-popups-to-escape-sandbox"');
    expect(html).toContain('sandbox="allow-same-origin"');
    expect(html).not.toContain('allow-scripts');
  });

  it('without a DOM to check it, a dark reader shows the body on a paper card', () => {
    const html = renderToStaticMarkup(
      <MessageBodyFrame html="<p>Hi</p>" title="Message" options={options} scheme="dark" />,
    );
    expect(html).toContain('data-look="paper"');
    expect(html).toContain('rounded-lg');
  });
});

describe('BodyLookToggle', () => {
  it('names the look it switches to', () => {
    expect(renderToStaticMarkup(<BodyLookToggle original={false} />)).toContain('Show original');
    expect(renderToStaticMarkup(<BodyLookToggle original />)).toContain('Show dark');
  });
});
