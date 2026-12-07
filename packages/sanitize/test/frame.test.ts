// SPDX-License-Identifier: AGPL-3.0-only

import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import {
  backgroundBehind,
  buildFrameDocument,
  checkContrast,
  classifyBody,
  contentSecurityPolicy,
  isImageProxyOrigin,
  parseColor,
  pinColorScheme,
  type FrameColors,
  type FrameLook,
} from '../src/frame.ts';
import { DARK_MODE_FIXTURES, fixtureDocument, fixtureFragment } from './dark-mode-fixtures.ts';
import { blockOptions, sanitizer } from './fixtures.ts';

const DARK: FrameColors = {
  background: 'transparent',
  text: 'rgb(236, 237, 240)',
  link: 'rgb(160, 170, 255)',
  quote: 'rgb(70, 72, 80)',
  font: 'system-ui, sans-serif',
};
const PAPER: FrameColors = {
  background: 'rgb(244, 244, 246)',
  text: 'rgb(32, 33, 38)',
  link: 'rgb(70, 72, 200)',
  quote: 'rgb(210, 210, 216)',
  font: 'system-ui, sans-serif',
};
/** The reader surface behind a transparent dark frame. */
const BACKDROP = 'rgb(26, 26, 30)';

const csp = (doc: string) => /Content-Security-Policy" content="([^"]*)"/.exec(doc)![1]!;

function render(html: string, look: FrameLook = 'dark') {
  const colors = look === 'dark' ? DARK : PAPER;
  return new JSDOM(buildFrameDocument(html, { look, colors })).window.document;
}

/**
 * jsdom does not evaluate media queries; apply `prefers-color-scheme: dark` blocks as a
 * browser with a dark frame would, by lifting their rules out.
 */
function asDarkScheme(html: string): string {
  const open = /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{/i;
  let out = html;
  for (let m = open.exec(out); m; m = open.exec(out)) {
    let depth = 1;
    let i = m.index + m[0].length;
    while (depth > 0 && i < out.length) {
      if (out[i] === '{') depth++;
      else if (out[i] === '}') depth--;
      i++;
    }
    out = out.slice(0, m.index) + out.slice(m.index + m[0].length, i - 1) + out.slice(i);
  }
  return out;
}

const fragmentRoot = (html: string) => new JSDOM(`<body>${html}</body>`).window.document;

describe('buildFrameDocument', () => {
  it('puts a strict CSP first, blocking remote images by default', () => {
    const doc = buildFrameDocument('<p>x</p>', { look: 'dark', colors: DARK });
    expect(doc).toMatch(
      /^<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"/,
    );
    expect(csp(doc)).toBe(
      "default-src 'none'; script-src 'none'; img-src data: cophrase:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'",
    );
  });

  it('flips color-scheme with the look, in the meta and the stylesheet', () => {
    const dark = buildFrameDocument('', { look: 'dark', colors: DARK });
    expect(dark).toContain('<meta name="color-scheme" content="dark">');
    expect(dark).toContain(':root{color-scheme:dark;background:transparent');
    for (const look of ['light', 'paper'] as const) {
      const doc = buildFrameDocument('', { look, colors: PAPER });
      expect(doc).toContain('<meta name="color-scheme" content="light">');
      expect(doc).toContain(':root{color-scheme:light;');
    }
    // Paper sits inset on its card.
    expect(buildFrameDocument('', { look: 'paper', colors: PAPER })).toContain('padding:16px 20px');
  });

  it('allows the given image sources, and https or only the proxy once remote images are on', () => {
    const sources = ['https://mail.example.test', 'http://localhost:4100', 'cophrase:'];
    expect(
      csp(buildFrameDocument('', { look: 'light', colors: PAPER, imageSources: sources })),
    ).toContain('img-src data: https://mail.example.test http://localhost:4100 cophrase:;');
    expect(contentSecurityPolicy({ remoteImages: 'allow' })).toContain(
      'img-src data: cophrase: https:;',
    );
    expect(
      contentSecurityPolicy({
        remoteImages: 'allow',
        imageProxyOrigin: 'https://img.example.test',
      }),
    ).toContain('img-src data: cophrase: https://img.example.test;');
    expect(
      contentSecurityPolicy({ remoteImages: 'allow', imageProxyOrigin: 'http://localhost:4400' }),
    ).toContain('img-src data: cophrase: http://localhost:4400;');
    expect(isImageProxyOrigin('https://mail.example.test')).toBe(true);
    expect(isImageProxyOrigin('http://app.localhost:3000')).toBe(true);
    expect(isImageProxyOrigin('http://[::1]:4400')).toBe(true);
    expect(isImageProxyOrigin('http://192.168.1.5:3000')).toBe(false);
    expect(isImageProxyOrigin('https://x.test; img-src *')).toBe(false);
    // The desktop loads proxied images through its own scheme: nothing beyond it is allowed.
    expect(
      contentSecurityPolicy({ remoteImages: 'allow', imageProxyOrigin: 'cophrase:' }),
    ).toContain('img-src data: cophrase:;');
    for (const open of [
      'https:',
      'http:',
      'data:',
      'blob:',
      'javascript:',
      'cophrase: https:',
      'x-app:',
      'chrome-extension:',
    ]) {
      expect(isImageProxyOrigin(open)).toBe(false);
    }
    // Plain http is for loopback development servers only.
    expect(() =>
      contentSecurityPolicy({ remoteImages: 'allow', imageProxyOrigin: 'http://img.example.test' }),
    ).toThrow();
  });

  it('rejects sources and colors that could inject directives or rules', () => {
    expect(() =>
      contentSecurityPolicy({
        remoteImages: 'allow',
        imageProxyOrigin: 'https://x.test; script-src *',
      }),
    ).toThrow();
    expect(() => contentSecurityPolicy({ imageSources: ["'unsafe-inline'"] })).toThrow();
    expect(() => contentSecurityPolicy({ imageSources: ['https://a.test *'] })).toThrow();
    for (const bad of ['red;}body{display:none', 'red</style><script>', 'red/*', 'u\\72l']) {
      expect(() =>
        buildFrameDocument('', { look: 'dark', colors: { ...DARK, text: bad } }),
      ).toThrow();
    }
  });
});

describe('pinColorScheme', () => {
  const html =
    '<style>.a{color:red}@media (prefers-color-scheme: dark){.a{color:#eee}}' +
    '@media screen and (PREFERS-COLOR-SCHEME:light){.b{color:#111}}</style>' +
    '<div class="cophrase-body"><p>Our (prefers-color-scheme: dark) tip</p></div>';

  it('pins the body’s own scheme rules to the look, in style blocks only', () => {
    const dark = pinColorScheme(html, 'dark');
    expect(dark).toContain('@media (min-width:0px){.a{color:#eee}}');
    expect(dark).toContain('@media screen and ((max-width:0px) and (min-width:1px)){.b');
    expect(dark).toContain('<p>Our (prefers-color-scheme: dark) tip</p>');
    const light = pinColorScheme(html, 'light');
    expect(light).toContain('@media ((max-width:0px) and (min-width:1px)){.a{color:#eee}}');
    expect(light).toContain('@media screen and (min-width:0px){.b');
  });

  it('is applied by the frame document for its look', () => {
    expect(buildFrameDocument(html, { look: 'dark', colors: DARK })).toContain(
      '@media (min-width:0px){.a{color:#eee}}',
    );
    expect(buildFrameDocument(html, { look: 'paper', colors: PAPER })).toContain(
      '@media ((max-width:0px) and (min-width:1px)){.a{color:#eee}}',
    );
  });
});

describe('classifyBody', () => {
  const classify = (html: string) => classifyBody(fragmentRoot(html));

  it('treats bodies without page colors as neutral', () => {
    expect(classify('<div class="cophrase-body"><p>Hi</p></div>')).toBe('neutral');
    expect(classify('<div class="cophrase-body"><table><tr><td>x</td></tr></table></div>')).toBe(
      'neutral',
    );
    // Colors deeper in the body are left to the contrast check.
    expect(classify('<div class="cophrase-body"><p style="color:#333">x</p></div>')).toBe(
      'neutral',
    );
    expect(
      classify(
        '<div class="cophrase-body"><table><tr><td><table bgcolor="#fff"><tr><td>x</td></tr></table></td></tr></table></div>',
      ),
    ).toBe('neutral');
  });

  it('keeps bodies and outer tables that paint their own page as styled', () => {
    expect(classify('<div class="cophrase-body" style="background-color:#fff">x</div>')).toBe(
      'styled',
    );
    expect(classify('<div class="cophrase-body" style="color: #222">x</div>')).toBe('styled');
    expect(
      classify(
        '<div class="cophrase-body"><table bgcolor="#eee"><tr><td>x</td></tr></table></div>',
      ),
    ).toBe('styled');
    expect(
      classify(
        '<div class="cophrase-body"><table style="background:url(x.png)"><tr><td>x</td></tr></table></div>',
      ),
    ).toBe('styled');
    expect(
      classify('<style>body { background: #fff }</style><div class="cophrase-body">x</div>'),
    ).toBe('styled');
    expect(
      classify('<style>.cophrase-body table{color:#111}</style><div class="cophrase-body">x</div>'),
    ).toBe('styled');
    // A received body's bgcolor reaches the wrapper as a style.
    const sanitized = sanitizer.sanitize('<body bgcolor="#ffffff"><p>x</p></body>', blockOptions);
    expect(classifyBody(fragmentRoot(sanitized.html))).toBe('styled');
  });

  it('recognises mail with its own dark-mode styles', () => {
    expect(
      classify(
        '<style>@media (prefers-color-scheme: dark) { .x { color: #eee } }</style><div class="cophrase-body" style="background:#fff">x</div>',
      ),
    ).toBe('adaptive');
  });
});

describe('parseColor', () => {
  it('reads computed and authored forms', () => {
    expect(parseColor('rgb(255, 0, 0)')).toEqual([1, 0, 0, 1]);
    expect(parseColor('rgba(0, 0, 255, 0.5)')).toEqual([0, 0, 1, 0.5]);
    expect(parseColor('rgb(0 255 0 / 25%)')).toEqual([0, 1, 0, 0.25]);
    expect(parseColor('#fff')).toEqual([1, 1, 1, 1]);
    expect(parseColor('#00000080')![3]).toBeCloseTo(0.5, 2);
    expect(parseColor('transparent')).toEqual([0, 0, 0, 0]);
    expect(parseColor('color(srgb 1 1 1)')).toEqual([1, 1, 1, 1]);
    const white = parseColor('oklch(1 0 0)')!;
    expect(white.slice(0, 3).map((c) => Math.round(c * 255))).toEqual([255, 255, 255]);
    expect(parseColor('oklch(0.5 0.1 200 / 0.4)')![3]).toBeCloseTo(0.4);
  });

  it('returns null for what it cannot read', () => {
    for (const value of ['lab(50% 40 59)', 'currentcolor', 'red', 'rgb(1, 2)', '#12345'])
      expect(parseColor(value)).toBeNull();
  });
});

describe('checkContrast', () => {
  it('passes app text on the dark backdrop and fails dark ink on it', () => {
    const ok = checkContrast(render('<div class="cophrase-body"><p>Hello</p></div>'), {
      backdrop: BACKDROP,
      budgetMs: 1000,
    });
    expect(ok).toMatchObject({ ok: true, checked: 1 });
    expect(ok.lowest).toBeGreaterThan(12);

    const bad = checkContrast(
      render('<div class="cophrase-body"><p>Fine</p><p style="color:#333">Too dark</p></div>'),
      { backdrop: BACKDROP, budgetMs: 1000 },
    );
    expect(bad.ok).toBe(false);
    expect(bad.failures.map((f) => f.text)).toEqual(['Too dark']);
    expect(bad.failures[0]!.ratio).toBeLessThan(2);
  });

  it('composites translucent ink and backgrounds, and honours presentational colors', () => {
    const doc = render(
      '<div class="cophrase-body"><p style="color:rgba(236,237,240,0.3)">faint</p>' +
        '<table bgcolor="#ffffff"><tr><td><font color="#111111">inked</font></td></tr></table></div>',
    );
    const report = checkContrast(doc, { backdrop: BACKDROP, budgetMs: 1000 });
    expect(report.failures.map((f) => f.text)).toEqual(['faint']);
    expect(report.checked).toBe(2);
  });

  it('skips hidden and invisible text', () => {
    const doc = render(
      '<div class="cophrase-body"><p>shown</p><span style="display:none;color:#000">a</span>' +
        '<div style="opacity:0;color:#000">b</div><span style="font-size:0;color:#000">c</span>' +
        '<span style="color:transparent">d</span><div style="visibility:hidden;color:#000">e</div></div>',
    );
    expect(checkContrast(doc, { backdrop: BACKDROP, budgetMs: 1000 })).toMatchObject({
      ok: true,
      checked: 1,
    });
  });

  it('treats images, gradients and filters behind text as unknown', () => {
    for (const style of [
      'background-image:url(cophrase://x)',
      'background:linear-gradient(#000, #fff)',
      'filter:invert(1)',
    ]) {
      const doc = render(`<div class="cophrase-body"><div style="${style}"><p>x</p></div></div>`);
      expect(checkContrast(doc, { backdrop: BACKDROP, budgetMs: 1000 }).ok, style).toBe(false);
    }
  });

  it('gives up, failing, past its element limit', () => {
    const many = Array.from({ length: 30 }, (_, i) => `<p>${i}</p>`).join('');
    const doc = render(`<div class="cophrase-body">${many}</div>`);
    expect(checkContrast(doc, { backdrop: BACKDROP, budgetMs: 1000, limit: 10 }).ok).toBe(false);
    expect(checkContrast(doc, { backdrop: BACKDROP, budgetMs: 1000 }).ok).toBe(true);
  });

  it('reports the backdrop behind an element', () => {
    const doc = new JSDOM(
      '<div style="background:rgb(0,0,0)"><div style="background:rgba(255,255,255,0.5)"><i id="t">x</i></div></div>',
    ).window.document;
    expect(backgroundBehind(doc.getElementById('t')!)).toBe('rgb(128, 128, 128)');
    const img = new JSDOM('<div style="background-image:url(x)"><i id="t">x</i></div>').window
      .document;
    expect(backgroundBehind(img.getElementById('t')!)).toBeNull();
  });
});

describe('dark mode fixtures', () => {
  /**
   * The reader's rule: styled mail stays on paper; other mail is rendered dark and kept there
   * only if every text node reaches 4.5:1.
   */
  function outcome(html: string): 'dark' | 'paper' {
    const adaptation = classifyBody(fragmentRoot(html));
    if (adaptation === 'styled') return 'paper';
    const report = checkContrast(render(asDarkScheme(html)), {
      backdrop: BACKDROP,
      budgetMs: 1000,
    });
    return report.ok ? 'dark' : 'paper';
  }

  it.each(DARK_MODE_FIXTURES.map((f) => [f.id, f] as const))('%s', (_id, fixture) => {
    const sanitized = sanitizer.sanitize(fixtureDocument(fixture), blockOptions);
    expect(sanitized.unrenderable).toBe(false);
    expect(outcome(sanitized.html)).toBe(fixture.expected);
    // The browser-side copy of the fixture behaves the same as the sanitized original.
    expect(outcome(fixtureFragment(fixture))).toBe(fixture.expected);
  });

  it('every fixture shown dark reaches 4.5:1 on every text node', () => {
    for (const fixture of DARK_MODE_FIXTURES.filter((f) => f.expected === 'dark')) {
      const html = sanitizer.sanitize(fixtureDocument(fixture), blockOptions).html;
      const report = checkContrast(render(asDarkScheme(html)), {
        backdrop: BACKDROP,
        budgetMs: 1000,
      });
      expect(report.checked, fixture.id).toBeGreaterThan(0);
      expect(report.lowest, fixture.id).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('the sanitizer keeps the dark-mode styles the frame relies on', () => {
    const fixture = DARK_MODE_FIXTURES.find((f) => f.id === 'adaptive')!;
    const html = sanitizer.sanitize(fixtureDocument(fixture), blockOptions).html;
    expect(html).toMatch(/@media \(prefers-color-scheme: ?dark\)/);
  });
});
