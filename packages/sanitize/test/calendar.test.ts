// SPDX-License-Identifier: AGPL-3.0-only

// The calendar profile: descriptions rendered inline, so nothing executable, navigating, remote,
// styled or DOM-clobbering survives, and text, links and basic formatting do.
import { parse } from 'parse5';
import { describe, expect, it } from 'vitest';
import {
  CALENDAR_ALLOWED_TAGS,
  CALENDAR_MAX_INPUT_CHARS,
  createCalendarSanitizer,
} from '../src/index.ts';
import { audit } from './oracle.ts';
import { VECTORS } from './vectors.ts';

const sanitizer = createCalendarSanitizer();

function html(input: string): string {
  const result = sanitizer.sanitize(input);
  if (!result.ok) throw new Error(result.reason);
  return result.html;
}

interface P5Node {
  nodeName: string;
  tagName?: string;
  attrs?: { name: string; value: string }[];
  childNodes?: P5Node[];
}

/** Every element and attribute of the output as a browser parses it. */
function walk(output: string): Array<{ tag: string; attrs: string[] }> {
  const fragment = parse(`<!doctype html><body>${output}</body>`) as unknown as P5Node;
  const found: Array<{ tag: string; attrs: string[] }> = [];
  const visit = (node: P5Node) => {
    if (node.tagName)
      found.push({ tag: node.tagName, attrs: (node.attrs ?? []).map((a) => a.name) });
    for (const child of node.childNodes ?? []) visit(child);
  };
  visit(fragment);
  return found.filter((n) => !['html', 'head', 'body'].includes(n.tag));
}

describe('calendar profile', () => {
  it('keeps text, links and basic formatting', () => {
    expect(
      html(
        '<p>Agenda:</p><ul><li><b>One</b></li><li><i>Two</i></li></ul>' +
          '<a href="https://meet.example.com/abc">Join</a> <a href="mailto:a@example.com">mail</a>',
      ),
    ).toBe(
      '<p>Agenda:</p><ul><li><b>One</b></li><li><i>Two</i></li></ul>' +
        '<a href="https://meet.example.com/abc" rel="noopener noreferrer nofollow">Join</a> ' +
        '<a href="mailto:a@example.com" rel="noopener noreferrer nofollow">mail</a>',
    );
  });

  it('drops images, styles, classes, ids, names and forms', () => {
    const output = html(
      '<div id="app" class="x" style="position:fixed" name="cookie">t</div>' +
        '<img src="https://tracker.example/p.gif"><p style="background:url(https://t.example/a)">p</p>' +
        '<form action="https://evil.example"><input name="password"><button>Go</button></form>' +
        '<table><tr><td>cell</td></tr></table><video src="https://v.example/a.mp4"></video>',
    );
    expect(output).not.toMatch(
      /id=|class=|style=|name=|<img|<form|<input|<button|<video|<table|tracker|evil/,
    );
    expect(output).toContain('t');
    expect(output).toContain('cell');
  });

  it('only keeps http(s), mailto and tel links, without credentials', () => {
    const output = html(
      '<a href="javascript:alert(1)">a</a><a href="data:text/html,x">b</a>' +
        '<a href="//evil.example">c</a><a href="/relative">d</a><a href="cophrase://x">e</a>' +
        '<a href="https://user:pw@bank.example.evil.test/">f</a><a href=" https://ok.example/ ">g</a>',
    );
    const hrefs = [...output.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    expect(hrefs).toEqual(['https://ok.example/']);
  });

  it('never outputs a tag outside the allowlist, for every XSS vector', () => {
    const allowed = new Set<string>(CALENDAR_ALLOWED_TAGS);
    for (const vector of VECTORS) {
      const payload = vector.html.replaceAll('__X__', 'parent.__hit()');
      const result = sanitizer.sanitize(payload);
      if (!result.ok) continue;
      expect(audit(result.html), vector.id).toEqual([]);
      for (const node of walk(result.html)) {
        expect(allowed.has(node.tag), `${vector.id}: <${node.tag}>`).toBe(true);
        for (const attr of node.attrs) {
          expect(['href', 'rel'], `${vector.id}: ${attr}`).toContain(attr);
        }
      }
      // Sanitizing the output again changes nothing (no mutation through re-parsing).
      const again = sanitizer.sanitize(result.html);
      expect(again.ok && again.html, vector.id).toBe(result.html);
    }
  });

  it('gives a text form and refuses oversized or deeply nested input', () => {
    const result = sanitizer.sanitize('<p>Line one</p><p>Line <b>two</b></p>');
    expect(result.ok && result.text).toBe('Line one\n\nLine two');
    expect(sanitizer.sanitize('x'.repeat(CALENDAR_MAX_INPUT_CHARS + 1))).toEqual({
      ok: false,
      reason: 'too-large',
    });
    expect(sanitizer.sanitize('<div>'.repeat(100) + 'x')).toEqual({
      ok: false,
      reason: 'too-deep',
    });
  });
});
