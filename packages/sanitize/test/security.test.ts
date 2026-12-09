// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { blockOptions, sanitizer } from './fixtures.ts';
import { audit } from './oracle.ts';
import { MAX_DEPTH, MAX_INPUT_CHARS, createSanitizer } from '../src/index.ts';

/** CI sets TIMING_SCALE: a shared CI runner is several times slower than a developer machine. */
const TIMING_SCALE = Number(process.env['TIMING_SCALE']) || 1;

function run(html: string) {
  const r = sanitizer.sanitize(html, blockOptions);
  expect(r.unrenderable).toBe(false);
  return r;
}
const leaks = (html: string) => audit(html).filter((f) => f.severity !== 'dangerous');

describe('CSS tokenizer: escapes and unterminated urls', () => {
  const cases: Record<string, string> = {
    doubleEncodedEscape: `<div style="background:\\5c \\5c 75 rl(https://t.test/p)">x</div>`,
    singleEncodedEscape: `<div style="background:\\75 rl(https://t.test/p)">x</div>`,
    unterminatedUrl: `<div style="background:url(https://t.test/p">x</div>`,
    unterminatedQuoted: `<div style="background:url('https://t.test/p">x</div>`,
    unterminatedInStyle: `<style>p{background:url(https://t.test/p</style><p>x</p>`,
    backslashNewline: `<div style="background:u\\\nrl(https://t.test/p)">x</div>`,
    escapedFunction: `<div style="width:\\65 xpression(alert(1))">x</div>`,
    imageSet: `<div style="background:image-set('https://t.test/p' 1x)">x</div>`,
    imageFn: `<div style="background:image('https://t.test/p')">x</div>`,
    cssVariable: `<div style="--x:url(https://t.test/p);background:var(--x)">x</div>`,
    varFallback: `<div style="background:var(--y, url(https://t.test/p))">x</div>`,
    importEscaped: `<style>@\\69mport 'https://t.test/p';</style><p>x</p>`,
    importAfterRule: `<style>p{color:red}@import url(https://t.test/p);</style><p>x</p>`,
    fontFace: `<style>@font-face{font-family:f;src:url(https://t.test/p)}</style><p>x</p>`,
    cursor: `<div style="cursor:url(https://t.test/p),auto">x</div>`,
    mediaNested: `<style>@media print{p{background:url(\\68 ttps://t.test/p)}}</style><p>x</p>`,
    progid: `<div style="filter:progid:DXImageTransform.Microsoft.AlphaImageLoader(src='https://t.test/p')">x</div>`,
  };
  it.each(Object.entries(cases))('%s', (_name, html) => {
    const r = run(html);
    expect(leaks(r.html)).toEqual([]);
    expect(r.html).not.toMatch(/t\.test/);
    expect(r.html).not.toMatch(/\\[0-9a-f]{2}/i);
  });

  it('still keeps ordinary CSS and counts rewritten remote urls', () => {
    const r = run(
      `<style>.a{color:red;padding:4px}@media (max-width:600px){.a{width:100%}}</style><div class="a" style="background:url(https://i.test/x.png) no-repeat;color:blue">x</div>`,
    );
    expect(r.html).toContain('.a{color:red;padding:4px}');
    expect(r.html).toContain('@media (max-width:600px)');
    expect(r.html).toContain('color:blue');
    expect(r.remoteImages).toBe(1);
  });

  it('drops a style block beyond the CSS budget', () => {
    const big = `<style>${'.a{color:red}'.repeat(30_000)}</style><p>x</p>`; // about 390 KB
    const r = run(big);
    expect(r.html).not.toContain('.a{color:red}');
    expect(r.html).toContain('<p>x</p>');
  });

  it('parses long hostile CSS in linear time', () => {
    const hostile = `<div style="${'url('.repeat(20_000)}">x</div>`;
    const t = performance.now();
    run(hostile);
    expect(performance.now() - t).toBeLessThan(2000 * TIMING_SCALE);
  });
});

describe('rewriteUrl contract', () => {
  const opts = (rewriteUrl: (kind: string, ref: string) => string) => ({
    ...blockOptions,
    rewriteUrl: rewriteUrl as typeof blockOptions.rewriteUrl,
  });

  it('encodes refs so separators and dot segments never reach the rewriter raw', () => {
    const seen: string[] = [];
    sanitizer.sanitize(
      `<img src="cid:..%2F..%2Fother%2Fcid%2Fx"><img srcset="cid:a%2Cb 1x"><img src="cid:a,b/../c">`,
      opts((_k, ref) => {
        seen.push(ref);
        return `cophrase://m/${ref}`;
      }),
    );
    expect(seen.length).toBeGreaterThan(0);
    for (const ref of seen) expect(ref).not.toMatch(/[,/]|\.\./);
  });

  it.each([
    'javascript:alert(1)',
    'https://evil.test/x',
    'cophrase://m/a b',
    'cophrase://m/a,b',
    'cophrase://m/"x',
    '',
  ])('drops a rewriter result that is not a safe cophrase URL: %s', (bad) => {
    const r = sanitizer.sanitize(
      `<img src="cid:a"><a href="attachment:b">f</a><div style="background:url(cid:c)">x</div>`,
      opts(() => bad),
    );
    expect(r.html).not.toMatch(/javascript|evil|href=|src="[^d]/);
  });

  it('accepts a custom urlPattern', () => {
    const custom = createSanitizer({
      policyVersion: 'p',
      urlPattern: /^https:\/\/files\.example\.test\/[\w%/-]+$/,
    });
    const r = custom.sanitize(
      `<img src="cid:a">`,
      opts((_k, ref) => `https://files.example.test/${ref}`),
    );
    expect(r.html).toContain('src="https://files.example.test/a"');
  });

  it('throws on re-entrant sanitize from a rewriter and recovers afterwards', () => {
    expect(() =>
      sanitizer.sanitize(
        `<img src="cid:a">`,
        opts((_k, ref) => {
          sanitizer.sanitize('<p>inner</p>', blockOptions);
          return `cophrase://m/${ref}`;
        }),
      ),
    ).toThrow(/re-entrant/);
    expect(run('<p>ok</p>').html).toContain('<p>ok</p>');
  });
});

describe('size and depth caps', () => {
  it('returns unrenderable for oversized input without parsing it', () => {
    const r = sanitizer.sanitize('a'.repeat(MAX_INPUT_CHARS + 1), blockOptions);
    expect(r).toEqual({ unrenderable: true, reason: 'too-large', html: '', remoteImages: 0 });
  });

  it('returns unrenderable for deep nesting, via a string pre-scan only', () => {
    const r = sanitizer.sanitize('<div>'.repeat(MAX_DEPTH + 5), blockOptions);
    expect(r).toMatchObject({ unrenderable: true, reason: 'too-deep' });
    const tables = sanitizer.sanitize('<table><tr><td>'.repeat(MAX_DEPTH + 5), blockOptions);
    expect(tables).toMatchObject({ unrenderable: true, reason: 'too-deep' });
  });

  it('is not fooled by self-closing syntax or stray end tags on HTML elements', () => {
    const selfClosing = sanitizer.sanitize('<div/>'.repeat(MAX_DEPTH + 5), blockOptions);
    expect(selfClosing).toMatchObject({ unrenderable: true, reason: 'too-deep' });
    const stray = sanitizer.sanitize('<div></span>'.repeat(MAX_DEPTH + 5), blockOptions);
    expect(stray).toMatchObject({ unrenderable: true, reason: 'too-deep' });
  });

  it('enforces the cap on the parsed tree when the pre-scan is fooled', () => {
    const n = MAX_DEPTH + 5;
    const cases = {
      // svg breakout: `<div/>` after a breakout tag is an HTML element, so it does not close.
      breakout: `<svg><p>${'<div/>'.repeat(n)}`,
      // An end tag that the parser ignores (not in scope) must not lower the real depth.
      misnested: `<b>${'<div><button></b>'.repeat(n)}`,
      // A raw-text close tag inside a comment does not close anything.
      comment: `${'<div><!-- </div> -->'.repeat(n)}`,
    };
    for (const [name, html] of Object.entries(cases)) {
      expect(sanitizer.sanitize(html, blockOptions), name).toMatchObject({
        unrenderable: true,
        reason: 'too-deep',
      });
    }
  });

  it('honours self-closing tags inside svg', () => {
    const r = sanitizer.sanitize(`<svg>${'<path/>'.repeat(1000)}</svg>`, blockOptions);
    expect(r.unrenderable).toBe(false);
  });

  it('does not count implied-end elements as nesting', () => {
    const r = sanitizer.sanitize('<p>a'.repeat(1000) + '<li>b'.repeat(1000), blockOptions);
    expect(r.unrenderable).toBe(false);
  });

  it('accepts input at the nesting cap', () => {
    const html = '<div>'.repeat(MAX_DEPTH - 10) + 'x' + '</div>'.repeat(MAX_DEPTH - 10);
    expect(sanitizer.sanitize(html, blockOptions).unrenderable).toBe(false);
  });
});

describe('bulk sanitizing', () => {
  it('sanitizeMany yields to the event loop and keeps heap growth bounded', async () => {
    const row = '<tr><td style="color:red">cell</td></tr>';
    const html = `<table>${row.repeat(100)}</table>`;
    const yields: number[] = [];
    const timer = setInterval(() => yields.push(1), 1);
    const before = process.memoryUsage().heapUsed;
    const items = Array.from({ length: 200 }, () => ({ html, options: blockOptions }));
    const results = await sanitizer.sanitizeMany(items, { yieldEvery: 10 });
    clearInterval(timer);
    const growthMb = (process.memoryUsage().heapUsed - before) / 1e6;
    expect(results).toHaveLength(200);
    expect(results.every((r) => !r.unrenderable)).toBe(true);
    expect(yields.length).toBeGreaterThan(0); // timers ran between batches
    expect(growthMb).toBeLessThan(300);
  }, 30_000);
});
