// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment happy-dom
import { Editor, type JSONContent } from '@tiptap/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  composerExtensions,
  isAllowedLink,
  isLocalImage,
  setLocalImagePrefixes,
  textToDoc,
} from './schema.ts';
import { docImageBlobIds, serializeComposerDoc, unresolvedVariables } from './serialize.ts';

const BLOB = 'blb_01jbz8x7m3q4r5s6t7v8w9x0y1';
// The app's own blob server (set from the transport by the app).
setLocalImagePrefixes(['http://localhost:4400/v1/blobs/', 'http://localhost:4400/v1/mail/blobs/']);

describe('isLocalImage', () => {
  it('accepts only this server’s blob URLs, relative blob paths and the desktop proxy', () => {
    expect(isLocalImage(`http://localhost:4400/v1/blobs/${BLOB}`)).toBe(true);
    expect(isLocalImage(`/v1/blobs/${BLOB}`)).toBe(true);
    expect(isLocalImage('/v1/mail/blobs/messages/msg_x/cid/a%40b')).toBe(true);
    expect(isLocalImage(`cophrase://mail/v1/blobs/${BLOB}`)).toBe(true);
    // Another host with a blob-like path is remote (a tracking pixel).
    expect(isLocalImage(`https://tracker.example/v1/blobs/${BLOB}`)).toBe(false);
    expect(isLocalImage(`http://localhost:4400.tracker.example/v1/blobs/${BLOB}`)).toBe(false);
    expect(isLocalImage(`http://localhost:4401/v1/blobs/${BLOB}`)).toBe(false);
    expect(isLocalImage('//tracker.example/v1/blobs/x')).toBe(false);
    expect(isLocalImage('http://localhost:4400/v1/blobs/../../track.gif')).toBe(false);
    expect(isLocalImage('http://localhost:4400/v1/blobs/%2e%2e%2ftrack')).toBe(false);
  });
});
const ALLOWED_TAGS = new Set([
  'p',
  'br',
  'strong',
  'em',
  'u',
  's',
  'a',
  'ul',
  'ol',
  'li',
  'blockquote',
  'img',
]);

const editors: Editor[] = [];
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

function editor(content: JSONContent | string = '') {
  const element = document.createElement('div');
  document.body.append(element);
  const instance = new Editor({ element, extensions: composerExtensions(), content });
  editors.push(instance);
  return instance;
}

/** Pastes HTML into an empty editor the way a browser paste does, then serializes it. */
function paste(html: string) {
  const instance = editor();
  instance.view.pasteHTML(html);
  return { doc: instance.getJSON(), ...serializeComposerDoc(instance.getJSON()) };
}

function tagsOf(html: string): string[] {
  return [...html.matchAll(/<([a-z][a-z0-9]*)\b/gi)].map((m) => m[1]!.toLowerCase());
}

describe('serializeComposerDoc', () => {
  it('writes the fixed element set with inline styles and plain text', () => {
    const doc: JSONContent = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Hi ' },
            { type: 'text', text: 'Ada', marks: [{ type: 'bold' }, { type: 'italic' }] },
            { type: 'hardBreak' },
            {
              type: 'text',
              text: 'site',
              marks: [{ type: 'link', attrs: { href: 'https://example.com/?a=1&b=2' } }],
            },
          ],
        },
        { type: 'paragraph' },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }],
            },
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'two' }] }],
            },
          ],
        },
        {
          type: 'orderedList',
          attrs: { start: 3 },
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'three' }] }],
            },
          ],
        },
        {
          type: 'blockquote',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'quoted <b>' }] }],
        },
      ],
    };
    const { html, text } = serializeComposerDoc(doc);
    expect(html).toBe(
      '<p style="margin:0">Hi <strong><em>Ada</em></strong><br><a href="https://example.com/?a=1&amp;b=2">site</a></p>' +
        '<p style="margin:0"><br></p>' +
        '<ul style="margin:0;padding:0 0 0 24px"><li style="margin:0"><p style="margin:0">one</p></li><li style="margin:0"><p style="margin:0">two</p></li></ul>' +
        '<ol start="3" style="margin:0;padding:0 0 0 24px"><li style="margin:0"><p style="margin:0">three</p></li></ol>' +
        '<blockquote style="margin:0 0 0 8px;padding:0 0 0 12px;border-left:2px solid #d0d0d0;color:#555555"><p style="margin:0">quoted &lt;b&gt;</p></blockquote>',
    );
    expect(text).toBe(
      'Hi Ada\nsite (https://example.com/?a=1&b=2)\n\n- one\n- two\n3. three\n> quoted <b>',
    );
    expect(html).not.toMatch(/<style|class=/);
  });

  it('is empty for an empty editor', () => {
    expect(serializeComposerDoc({ type: 'doc', content: [{ type: 'paragraph' }] })).toEqual({
      html: '',
      text: '',
    });
    expect(serializeComposerDoc(null)).toEqual({ html: '', text: '' });
  });

  it('reduces unknown nodes to text and drops unknown marks and unsafe links', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Title' }] },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'x', marks: [{ type: 'textStyle', attrs: { color: 'red' } }] },
            {
              type: 'text',
              text: 'bad',
              marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }],
            },
            {
              type: 'text',
              text: 'tab',
              marks: [{ type: 'link', attrs: { href: 'java\tscript:alert(1)' } }],
            },
            {
              type: 'text',
              text: 'data',
              marks: [{ type: 'link', attrs: { href: 'data:text/html,<script>' } }],
            },
          ],
        },
        { type: 'iframe', attrs: { src: 'https://evil.example' } },
      ],
    } as JSONContent;
    const { html } = serializeComposerDoc(doc);
    expect(html).toBe('<p style="margin:0">Title</p><p style="margin:0">xbadtabdata</p>');
  });

  it('writes owned images as the caller chooses and drops remote ones', () => {
    const doc: JSONContent = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'image',
              attrs: {
                src: `http://localhost:4400/v1/blobs/${BLOB}`,
                blobId: BLOB,
                alt: 'chart "q3"',
              },
            },
            {
              type: 'image',
              attrs: { src: 'https://tracker.example/pixel.gif', blobId: null, alt: null },
            },
          ],
        },
      ],
    };
    const { html, text } = serializeComposerDoc(doc, {
      imageSrc: ({ blobId, src }) => (blobId ? `cid:${blobId}@cophrase` : src),
      contentIds: new Set([`${BLOB}@cophrase`]),
    });
    // A `cid:` that is not one of the draft's attachments is dropped (a template's or a forged one).
    const foreign = serializeComposerDoc(
      {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'image', attrs: { src: 'cid:other@example', blobId: null, alt: 'x' } },
            ],
          },
        ],
      },
      { contentIds: new Set([`${BLOB}@cophrase`]) },
    );
    expect(foreign.html).not.toContain('<img');
    expect(html).toBe(
      `<p style="margin:0"><img src="cid:${BLOB}@cophrase" alt="chart &quot;q3&quot;" style="max-width:100%;height:auto"></p>`,
    );
    expect(text).toBe('[chart "q3"]');
    expect(docImageBlobIds(doc)).toEqual([BLOB]);
  });

  it('lists unresolved variables in text, attributes and the subject', () => {
    const doc = textToDoc('Hi {{recipient.first_name}},\nsee {{ unknown.thing }}');
    expect(unresolvedVariables(doc, 'About {{sender.first_name}}')).toEqual([
      'sender.first_name',
      'recipient.first_name',
      'unknown.thing',
    ]);
    expect(unresolvedVariables(textToDoc('Hi Ada'), 'Plain')).toEqual([]);
  });
});

describe('isAllowedLink', () => {
  it('keeps http(s) and mailto only', () => {
    expect(isAllowedLink('https://a.example')).toBe(true);
    expect(isAllowedLink('mailto:a@b.example')).toBe(true);
    expect(isAllowedLink(' JavaScript:alert(1)')).toBe(false);
    expect(isAllowedLink('java\nscript:alert(1)')).toBe(false);
    expect(isAllowedLink('vbscript:x')).toBe(false);
    expect(isAllowedLink('/relative')).toBe(false);
  });
});

describe('pasted HTML', () => {
  const XSS = [
    '<img src=x onerror="alert(1)">',
    '<script>alert(1)</script>text',
    '<a href="javascript:alert(1)">click</a>',
    '<a href="java&#x09;script:alert(1)">tab</a>',
    '<a href="  javascript:alert(1)">space</a>',
    '<iframe src="https://evil.example"></iframe>',
    '<svg onload="alert(1)"><circle /></svg>',
    '<style>p{color:red}</style><p style="background:url(javascript:alert(1))">styled</p>',
    '<p onclick="alert(1)" onmouseover="alert(2)">handlers</p>',
    '<form action="https://evil.example"><input name="q"><button>go</button></form>',
    '<object data="x.swf"></object><embed src="x.swf">',
    '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>',
    '<img src="https://tracker.example/p.gif">',
    '<img src="https://tracker.example/v1/blobs/blb_01jbz8x7m3q4r5s6t7v8w9x0y1">',
    '<img src="data:image/png;base64,iVBORw0KGgo=">',
    '<base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=https://evil.example">',
    '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">data</a>',
    '<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript>',
  ];

  it.each(XSS)('neutralizes %s', (input) => {
    const { html } = paste(input);
    expect(html).not.toMatch(
      /<script|<iframe|<svg|<style|<form|<input|<object|<embed|<base|<meta/i,
    );
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).not.toMatch(/javascript:|data:/i);
    expect(html).not.toMatch(/tracker\.example/);
    for (const tag of tagsOf(html)) expect(ALLOWED_TAGS.has(tag)).toBe(true);
  });

  it('reduces rich HTML (Word, Docs, web pages) to the schema and keeps its text', () => {
    const { html, text } = paste(
      '<h1>Plan</h1><table><tr><td>cell A</td><td>cell B</td></tr></table>' +
        '<div><span style="font-weight:700">bold</span> and <i>italic</i></div>' +
        '<ul><li>one</li><li>two</li></ul><pre><code>code()</code></pre>' +
        '<p><a href="https://example.com" target="_blank" class="x">link</a></p>',
    );
    for (const tag of tagsOf(html)) expect(ALLOWED_TAGS.has(tag)).toBe(true);
    for (const word of ['Plan', 'cell A', 'cell B', 'bold', 'italic', 'one', 'two', 'code()']) {
      expect(text).toContain(word);
    }
    expect(html).toContain('<a href="https://example.com">link</a>');
    expect(html).toContain('<em>italic</em>');
    expect(html).not.toMatch(/target=|class=/);
  });

  it('keeps local images with their blob id', () => {
    const { doc, html } = paste(
      `<p>see <img src="http://localhost:4400/v1/blobs/${BLOB}" alt="shot"></p>`,
    );
    expect(docImageBlobIds(doc)).toEqual([BLOB]);
    expect(html).toContain(`src="http://localhost:4400/v1/blobs/${BLOB}"`);
  });
});

describe('loading stored content', () => {
  it('parses HTML through the schema (templates and signatures without a document)', () => {
    const instance = editor('<p>Hello <b>there</b><script>alert(1)</script></p><h2>x</h2>');
    const { html } = serializeComposerDoc(instance.getJSON());
    expect(html).toBe(
      '<p style="margin:0">Hello <strong>there</strong></p><p style="margin:0">x</p>',
    );
  });
});
