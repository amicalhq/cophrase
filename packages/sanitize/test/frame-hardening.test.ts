// SPDX-License-Identifier: AGPL-3.0-only

import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import {
  buildFrameDocument,
  checkContrast,
  classifyBody,
  documentStamp,
  holdsDocument,
  pinColorScheme,
  type FrameColors,
} from '../src/frame.ts';
import { blockOptions, sanitizer } from './fixtures.ts';

const DARK: FrameColors = {
  background: 'transparent',
  text: 'rgb(236, 237, 240)',
  link: 'rgb(160, 170, 255)',
  quote: 'rgb(70, 72, 80)',
  font: 'system-ui, sans-serif',
};
const BACKDROP = 'rgb(26, 26, 30)';
const NEVER = '((max-width:0px) and (min-width:1px))';

const render = (html: string) =>
  new JSDOM(buildFrameDocument(html, { look: 'dark', colors: DARK })).window.document;
const classify = (html: string) => classifyBody(new JSDOM(`<body>${html}</body>`).window.document);

describe('style values', () => {
  it('rejects values that load or evaluate something', () => {
    for (const bad of [
      'url(https://x.test/a.png)',
      'URL (x)',
      '@import x',
      'expression(alert(1))',
      'image-set("a.png" 1x)',
    ]) {
      expect(() =>
        buildFrameDocument('', { look: 'dark', colors: { ...DARK, background: bad } }),
      ).toThrow();
    }
  });
});

describe('pinColorScheme with negation', () => {
  it('keeps each replacement one parenthesized condition, so `not` still parses', () => {
    const notDark = '<style>@media not (prefers-color-scheme: dark){.a{color:#111}}</style>';
    expect(pinColorScheme(notDark, 'dark')).toContain('@media not (min-width:0px){');
    expect(pinColorScheme(notDark, 'light')).toContain(`@media not ${NEVER}{`);
    const notLight = '<style>@media not (prefers-color-scheme: light){.a{color:#eee}}</style>';
    expect(pinColorScheme(notLight, 'dark')).toContain(`@media not ${NEVER}{`);
    expect(pinColorScheme(notLight, 'light')).toContain('@media not (min-width:0px){');
  });

  it('relies on the sanitizer dropping media attributes on style blocks', () => {
    const out = sanitizer.sanitize(
      '<html><head><style media="(prefers-color-scheme: dark)">.a{color:#eee}</style></head>' +
        '<body><style media="print">.b{color:#000}</style><p class="a">x</p></body></html>',
      blockOptions,
    ).html;
    expect(out).toContain('.a{color:#eee}');
    expect(out).not.toMatch(/<style[^>]*\smedia=/i);
  });
});

describe('document stamps', () => {
  it('stamp each document with a hash of itself', () => {
    const a = buildFrameDocument('<p>a</p>', { look: 'dark', colors: DARK });
    const b = buildFrameDocument('<p>b</p>', { look: 'dark', colors: DARK });
    const stamp = documentStamp(a);
    expect(stamp).toMatch(/^[0-9a-f]{8}$/);
    expect(documentStamp(buildFrameDocument('<p>a</p>', { look: 'dark', colors: DARK }))).toBe(
      stamp,
    );
    expect(documentStamp(b)).not.toBe(stamp);
    expect(documentStamp(buildFrameDocument('<p>a</p>', { look: 'paper', colors: DARK }))).not.toBe(
      stamp,
    );
  });

  it('tell a loaded frame’s document apart from a newer srcdoc', () => {
    const a = buildFrameDocument('<p>a</p>', { look: 'dark', colors: DARK });
    const b = buildFrameDocument('<p>b</p>', { look: 'dark', colors: DARK });
    const loaded = new JSDOM(a).window.document;
    expect(holdsDocument(loaded, documentStamp(a))).toBe(true);
    expect(holdsDocument(loaded, documentStamp(b))).toBe(false);
    expect(holdsDocument(null, documentStamp(a))).toBe(false);
    expect(holdsDocument(loaded, null)).toBe(false);
  });
});

describe('contrast check limits', () => {
  it('gives up, failing, past its time budget', () => {
    const doc = render('<div class="cophrase-body"><p>x</p></div>');
    expect(checkContrast(doc, { backdrop: BACKDROP, budgetMs: -1 })).toMatchObject({
      ok: false,
      gaveUp: true,
    });
  });

  it('handles a deep body with one style lookup per element', () => {
    const depth = 300;
    const doc = render(
      `<div class="cophrase-body">${'<div>'.repeat(depth)}<p>deep</p>${'</div>'.repeat(depth)}</div>`,
    );
    const view = doc.defaultView!;
    const original = view.getComputedStyle.bind(view);
    let calls = 0;
    view.getComputedStyle = (el, pseudo) => {
      calls++;
      return original(el, pseudo);
    };
    const report = checkContrast(doc, { backdrop: BACKDROP, budgetMs: 5000 });
    expect(report).toMatchObject({ ok: true, checked: 1 });
    // Every element up to <html> once, plus the presentational-hint probe.
    expect(calls).toBeLessThanOrEqual(depth + 6);
  });
});

describe('outer wrappers', () => {
  it('count as the page when they paint', () => {
    expect(classify('<div class="cophrase-body"><div style="background:#fff">x</div></div>')).toBe(
      'styled',
    );
    expect(
      classify('<div class="cophrase-body"><center><div style="color:#333">x</div></center></div>'),
    ).toBe('styled');
  });

  it('leave callouts and inline colors to the contrast check', () => {
    expect(
      classify(
        '<div class="cophrase-body"><div><p>a</p><div style="background:#fff">b</div></div></div>',
      ),
    ).toBe('neutral');
    expect(classify('<div class="cophrase-body"><p style="color:#333">x</p></div>')).toBe(
      'neutral',
    );
  });
});
