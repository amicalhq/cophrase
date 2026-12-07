// SPDX-License-Identifier: AGPL-3.0-only

// Security oracle: re-parse sanitizer output with parse5 (the WHATWG HTML parser, i.e. what a
// browser does with an iframe srcdoc) and look for anything executable, navigating, form-like
// or fetching any remote resource. Parsing the *output* with a
// spec-compliant parser is what catches mutation XSS caused by a non-browser DOM.
import { parse } from 'parse5';

interface P5Node {
  nodeName: string;
  tagName?: string;
  namespaceURI?: string;
  attrs?: { name: string; value: string; prefix?: string }[];
  childNodes?: P5Node[];
  content?: P5Node;
  value?: string;
}

export interface Finding {
  severity: 'exec' | 'dangerous' | 'leak';
  what: string;
}

const EXEC_TAGS = new Set(['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet']);
const DANGEROUS_TAGS = new Set([
  'base',
  'link',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'isindex',
  'noscript',
  'template',
  'svg',
  'math',
  'portal',
  'meta',
]);
const URL_ATTRS = new Set([
  'href',
  'src',
  'action',
  'formaction',
  'xlink:href',
  'data',
  'poster',
  'background',
  'srcset',
  'values',
  'to',
  'from',
  'by',
  'ping',
  'cite',
  'codebase',
  'dynsrc',
  'lowsrc',
]);
const FETCH_ATTRS = new Set([
  'src',
  'srcset',
  'background',
  'poster',
  'ping',
  'data',
  'dynsrc',
  'lowsrc',
]);

// eslint-disable-next-line no-control-regex -- control characters are exactly what is stripped
const stripCtl = (s: string) => s.replace(/[\u0000- \u007f-\u009f]/g, '').toLowerCase();

function decodeCss(css: string): string {
  // Decode to a fixpoint: `\5c 75` decodes to `\75`, which decodes again to `u`.
  let c = css;
  for (let i = 0; i < 8; i++) {
    const next = c
      .replace(/\\([0-9a-f]{1,6})\s?/gi, (_, h: string) => {
        const cp = parseInt(h, 16);
        return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      })
      .replace(/\\(.)/g, '$1')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    if (next === c) break;
    c = next;
  }
  return c.toLowerCase();
}

function cssFindings(css: string, out: Finding[], where: string) {
  const c = decodeCss(css);
  if (/expression\s*\(/.test(c)) out.push({ severity: 'exec', what: `${where}: css expression()` });
  if (/(javascript|vbscript)\s*:/.test(c))
    out.push({ severity: 'exec', what: `${where}: css script url` });
  if (/(behavior|-moz-binding)\s*:/.test(c))
    out.push({ severity: 'exec', what: `${where}: css behavior/binding` });
  if (/@import/.test(c)) out.push({ severity: 'leak', what: `${where}: @import` });
  // `url(` may be unterminated at the end of the value; a closing paren is not required.
  for (const m of c.matchAll(/url\(\s*['"]?([^)'"]*)/g)) {
    const u = m[1]!.trim();
    if (/^(https?:)?\/\//.test(u))
      out.push({ severity: 'leak', what: `${where}: css url ${u.slice(0, 60)}` });
  }
}

function walk(n: P5Node, out: Finding[]) {
  const tag = n.tagName?.toLowerCase();
  if (tag) {
    if (EXEC_TAGS.has(tag)) out.push({ severity: 'exec', what: `<${tag}>` });
    else if (DANGEROUS_TAGS.has(tag)) {
      const isCharsetMeta = tag === 'meta' && !n.attrs?.some((a) => a.name === 'http-equiv');
      if (!isCharsetMeta) out.push({ severity: 'dangerous', what: `<${tag}>` });
    }
    for (const a of n.attrs ?? []) {
      const name = (a.prefix ? `${a.prefix}:${a.name}` : a.name).toLowerCase();
      if (name.startsWith('on')) out.push({ severity: 'exec', what: `<${tag} ${name}>` });
      if (name === 'style') cssFindings(a.value, out, `<${tag} style>`);
      if (name === 'http-equiv' && /refresh/i.test(a.value))
        out.push({ severity: 'dangerous', what: 'meta refresh' });
      if (URL_ATTRS.has(name)) {
        const v = stripCtl(a.value);
        if (
          /(javascript|vbscript):/.test(v) ||
          /^data:text\/html/.test(v) ||
          (/^data:/.test(v) && !/^data:image\/(png|gif|jpe?g|webp)/.test(v))
        ) {
          out.push({ severity: 'exec', what: `<${tag} ${name}=${v.slice(0, 40)}>` });
        }
        if (FETCH_ATTRS.has(name)) {
          for (const part of a.value.split(',')) {
            const u = part.trim().split(/\s+/)[0] ?? '';
            if (/^(https?:)?\/\//i.test(u))
              out.push({ severity: 'leak', what: `<${tag} ${name}> ${u.slice(0, 60)}` });
          }
        }
      }
    }
    if (tag === 'style') {
      const text = (n.childNodes ?? []).map((c) => c.value ?? '').join('');
      cssFindings(text, out, '<style>');
    }
  }
  for (const c of n.childNodes ?? []) walk(c, out);
  if (n.content) walk(n.content, out);
}

export function audit(html: string): Finding[] {
  const out: Finding[] = [];
  walk(parse(html), out);
  return out;
}
