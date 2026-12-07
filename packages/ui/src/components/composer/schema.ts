// SPDX-License-Identifier: AGPL-3.0-only

// The composer's fixed schema: MIT Tiptap extensions only (paragraph, hard break, bold, italic,
// underline, strike, link, bullet and ordered lists, blockquote, inline image, placeholder) plus
// undo history and a decoration that highlights template variables. Anything else in pasted or
// loaded HTML is reduced to this schema by the parser (unknown elements keep their text).
//
// Images: only local images parse (an owned blob or a reader blob of quoted mail), so pasted
// remote images (trackers) and `data:` URLs never enter a draft. An owned image carries its
// blob id, which becomes a `cid:` reference when the draft is sent.
import { Extension, type AnyExtension } from '@tiptap/core';
import Blockquote from '@tiptap/extension-blockquote';
import Bold from '@tiptap/extension-bold';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import Image from '@tiptap/extension-image';
import Italic from '@tiptap/extension-italic';
import Link from '@tiptap/extension-link';
import { BulletList, ListItem, ListKeymap, OrderedList } from '@tiptap/extension-list';
import Paragraph from '@tiptap/extension-paragraph';
import Strike from '@tiptap/extension-strike';
import Text from '@tiptap/extension-text';
import Underline from '@tiptap/extension-underline';
import { Placeholder, UndoRedo } from '@tiptap/extensions';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { Node as PMNode } from '@tiptap/pm/model';

import { blobIdOf, isAllowedLink, isLocalImage } from './local.ts';

export {
  blobIdOf,
  COMPOSER_MARKS,
  COMPOSER_NODES,
  EMPTY_DOC,
  isAllowedLink,
  isLocalImage,
  setLocalImagePrefixes,
  textToDoc,
  type Editor,
  type JSONContent,
} from './local.ts';

const ComposerImage = Image.extend({
  addAttributes() {
    return {
      src: { default: null },
      alt: { default: null },
      blobId: {
        default: null,
        parseHTML: (element) =>
          element.getAttribute('data-blob-id') ?? blobIdOf(element.getAttribute('src')),
        renderHTML: (attributes) =>
          attributes.blobId ? { 'data-blob-id': String(attributes.blobId) } : {},
      },
    };
  },
  parseHTML() {
    return [
      {
        tag: 'img[src]',
        getAttrs: (element) => (isLocalImage(element.getAttribute('src')) ? null : false),
      },
    ];
  },
}).configure({ inline: true, allowBase64: false });

/**
 * Shift-Enter only: ⌘/Ctrl-Enter is the composer's Send (a shortcut, not a line break).
 */
const ComposerHardBreak = HardBreak.extend({
  addKeyboardShortcuts() {
    return { 'Shift-Enter': () => this.editor.commands.setHardBreak() };
  },
});

/** No keyboard shortcut: ⌘/Ctrl-Shift-B is the composer's Bcc. The toolbar toggles quotes. */
const ComposerBlockquote = Blockquote.extend({
  addKeyboardShortcuts() {
    return {};
  },
});

const VARIABLE = /\{\{\s*[A-Za-z0-9_.]+\s*\}\}/g;

function variableDecorations(doc: PMNode): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return;
    for (const match of node.text.matchAll(VARIABLE)) {
      const from = pos + match.index;
      decorations.push(
        Decoration.inline(from, from + match[0].length, {
          class: 'cp-template-var rounded-sm bg-accent-soft px-0.5 text-fg ring-1 ring-accent',
          'data-template-variable': match[0],
        }),
      );
    }
  });
  return DecorationSet.create(doc, decorations);
}

/** Highlights `{{variable}}` text left unresolved by a template (sending is blocked until edited). */
export const TemplateVariableHighlight = Extension.create({
  name: 'templateVariableHighlight',
  addProseMirrorPlugins() {
    const key = new PluginKey('templateVariableHighlight');
    return [
      new Plugin({
        key,
        state: {
          init: (_config, state) => variableDecorations(state.doc),
          apply: (tr, old) => (tr.docChanged ? variableDecorations(tr.doc) : old),
        },
        props: { decorations: (state) => key.getState(state) as DecorationSet },
      }),
    ];
  },
});

/** Cleans pasted HTML before the parser reduces it to the schema (see `cleanPastedHtml`). */
const PasteCleaner = Extension.create({
  name: 'pasteCleaner',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('pasteCleaner'),
        props: { transformPastedHTML: (html) => cleanPastedHtml(html) },
      }),
    ];
  },
});

export interface ComposerExtensionOptions {
  /** Shown while the editor is empty. */
  placeholder?: string;
}

/** The composer's extensions, in a fixed order (also used to parse and test). */
export function composerExtensions(options: ComposerExtensionOptions = {}): AnyExtension[] {
  return [
    Document,
    Paragraph,
    Text,
    ComposerHardBreak,
    Bold,
    Italic,
    Underline,
    Strike,
    Link.configure({
      openOnClick: false,
      autolink: true,
      linkOnPaste: true,
      defaultProtocol: 'https',
      protocols: [],
      HTMLAttributes: { rel: 'noopener noreferrer nofollow', target: null, class: null },
      isAllowedUri: (url) => isAllowedLink(url),
      shouldAutoLink: (url) => isAllowedLink(url) || /^[a-z0-9.-]+\.[a-z]{2,}/i.test(url),
    }),
    BulletList,
    OrderedList,
    ListItem,
    ListKeymap,
    ComposerBlockquote,
    ComposerImage,
    Placeholder.configure({ placeholder: options.placeholder ?? '' }),
    UndoRedo,
    TemplateVariableHighlight,
    PasteCleaner,
  ];
}

/**
 * Removes elements that should never reach the parser from pasted HTML (scripts, styles, frames,
 * forms, metadata). Parses with an inert `DOMParser` document, so nothing loads or runs.
 */
export function cleanPastedHtml(html: string): string {
  if (typeof DOMParser === 'undefined') return '';
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  parsed
    .querySelectorAll(
      'script,style,link,meta,base,title,iframe,frame,frameset,object,embed,applet,form,input,button,select,textarea,template,svg,math,noscript',
    )
    .forEach((element) => element.remove());
  return parsed.body.innerHTML;
}
