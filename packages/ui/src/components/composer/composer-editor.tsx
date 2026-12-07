// SPDX-License-Identifier: AGPL-3.0-only

import {
  IconBlockquote,
  IconBold,
  IconItalic,
  IconLink,
  IconList,
  IconListNumbers,
  IconStrikethrough,
  IconUnderline,
} from '@tabler/icons-react';
import type { Editor, JSONContent } from '@tiptap/core';
import { EditorContent, useEditor, useEditorState } from '@tiptap/react';
import { BubbleMenu } from '@tiptap/react/menus';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/button.tsx';
import { Input } from '../ui/input.tsx';
import { Toggle } from '../ui/toggle.tsx';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.tsx';
import { EMPTY_DOC, isAllowedLink } from './local.ts';
import { composerExtensions } from './schema.ts';

export interface ComposerImage {
  /** A loadable URL for display (the blob route through the transport). */
  src: string;
  blobId: string | null;
  alt?: string;
}

export interface ComposerEditorHandle {
  editor: Editor | null;
  focus(position?: 'start' | 'end'): void;
  /** The current document. */
  getDoc(): JSONContent;
  /** Replaces the whole document (HTML is parsed and reduced to the schema). */
  setContent(content: JSONContent | string): void;
  /** Inserts at the cursor (HTML is parsed and reduced to the schema). */
  insertContent(content: JSONContent | JSONContent[] | string): void;
  insertImage(image: ComposerImage): void;
}

export interface ComposerEditorProps {
  /** Initial content: a document, HTML (reduced to the schema) or nothing. */
  initialContent?: JSONContent | string | null;
  onChange?: (doc: JSONContent) => void;
  placeholder?: string;
  /** Accessible name of the text area. */
  label: string;
  /** Files pasted or dropped into the editor (images are inserted by the caller once uploaded). */
  onFiles?: (files: File[]) => void;
  autoFocus?: boolean;
  /**
   * Sees each keydown before the editor's own keymap; return true when the app handled it (its
   * shortcuts), so the editor leaves the key alone.
   */
  onShortcutKey?: (event: KeyboardEvent) => boolean;
  /**
   * The formatting toolbar: `true` (default) shows it under the text, `'selection'` shows it as
   * a small floating bubble over selected text, `false` hides it.
   */
  toolbar?: boolean | 'selection';
  className?: string;
  /** Classes for the editable area (height, padding). */
  contentClassName?: string;
  'data-testid'?: string;
}

function ToolbarToggle({
  label,
  pressed,
  onPressedChange,
  children,
}: {
  label: string;
  pressed: boolean;
  onPressedChange: () => void;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Toggle
            size="sm"
            aria-label={label}
            pressed={pressed}
            onPressedChange={onPressedChange}
            // Keep the editor's selection: toolbar buttons never take focus from it on click.
            onMouseDown={(event) => event.preventDefault()}
            className="size-7 min-w-7 text-fg-tertiary hover:text-fg data-[pressed]:bg-selected data-[pressed]:text-fg"
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}

function LinkEditor({ editor, onDone }: { editor: Editor; onDone: () => void }) {
  const current = editor.getAttributes('link').href as string | undefined;
  const [href, setHref] = React.useState(current ?? '');
  const apply = () => {
    const value = href.trim();
    const chain = editor.chain().focus().extendMarkRange('link');
    if (!value) chain.unsetLink().run();
    else {
      const url = /^[a-z][a-z0-9+.-]*:/i.test(value)
        ? value
        : value.includes('@') && !value.includes('/')
          ? `mailto:${value}`
          : `https://${value}`;
      if (isAllowedLink(url)) chain.setLink({ href: url }).run();
    }
    onDone();
  };
  return (
    <div
      className="flex items-center gap-1.5 border-t border-border px-2 py-1.5"
      data-testid="link-editor"
    >
      <Input
        autoFocus
        aria-label="Link address"
        placeholder="Paste or type a link"
        value={href}
        onChange={(event) => setHref(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            apply();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            onDone();
            editor.commands.focus();
          }
        }}
        className="h-7"
      />
      <Button size="sm" variant="ghost" onClick={apply}>
        {href.trim() ? 'Apply' : 'Remove'}
      </Button>
    </div>
  );
}

function Toolbar({ editor }: { editor: Editor }) {
  const [linking, setLinking] = React.useState(false);
  const state = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive('bold'),
      italic: e.isActive('italic'),
      underline: e.isActive('underline'),
      strike: e.isActive('strike'),
      link: e.isActive('link'),
      bulletList: e.isActive('bulletList'),
      orderedList: e.isActive('orderedList'),
      blockquote: e.isActive('blockquote'),
    }),
  });
  const run = (fn: (chain: ReturnType<Editor['chain']>) => ReturnType<Editor['chain']>) => () =>
    void fn(editor.chain().focus()).run();
  return (
    <div data-testid="composer-toolbar">
      <div className="flex items-center gap-0.5" role="toolbar" aria-label="Formatting">
        <ToolbarToggle
          label="Bold"
          pressed={state.bold}
          onPressedChange={run((c) => c.toggleBold())}
        >
          <IconBold stroke={1.75} />
        </ToolbarToggle>
        <ToolbarToggle
          label="Italic"
          pressed={state.italic}
          onPressedChange={run((c) => c.toggleItalic())}
        >
          <IconItalic stroke={1.75} />
        </ToolbarToggle>
        <ToolbarToggle
          label="Underline"
          pressed={state.underline}
          onPressedChange={run((c) => c.toggleUnderline())}
        >
          <IconUnderline stroke={1.75} />
        </ToolbarToggle>
        <ToolbarToggle
          label="Strikethrough"
          pressed={state.strike}
          onPressedChange={run((c) => c.toggleStrike())}
        >
          <IconStrikethrough stroke={1.75} />
        </ToolbarToggle>
        <ToolbarToggle
          label="Link"
          pressed={state.link}
          onPressedChange={() => setLinking((v) => !v)}
        >
          <IconLink stroke={1.75} />
        </ToolbarToggle>
        <ToolbarToggle
          label="Bulleted list"
          pressed={state.bulletList}
          onPressedChange={run((c) => c.toggleBulletList())}
        >
          <IconList stroke={1.75} />
        </ToolbarToggle>
        <ToolbarToggle
          label="Numbered list"
          pressed={state.orderedList}
          onPressedChange={run((c) => c.toggleOrderedList())}
        >
          <IconListNumbers stroke={1.75} />
        </ToolbarToggle>
        <ToolbarToggle
          label="Quote"
          pressed={state.blockquote}
          onPressedChange={run((c) => c.toggleBlockquote())}
        >
          <IconBlockquote stroke={1.75} />
        </ToolbarToggle>
      </div>
      {linking ? <LinkEditor editor={editor} onDone={() => setLinking(false)} /> : null}
    </div>
  );
}

/**
 * The composer's rich-text editor (Tiptap, fixed schema). Pasted HTML is cleaned and reduced to
 * the schema; pasted or dropped files go to `onFiles` (images are inserted once uploaded).
 */
export const ComposerEditor = React.forwardRef<ComposerEditorHandle, ComposerEditorProps>(
  function ComposerEditor(
    {
      initialContent,
      onChange,
      placeholder,
      label,
      onFiles,
      onShortcutKey,
      autoFocus,
      toolbar = true,
      className,
      contentClassName,
      'data-testid': testId,
    },
    ref,
  ) {
    const callbacks = React.useRef({ onChange, onFiles, onShortcutKey });
    callbacks.current = { onChange, onFiles, onShortcutKey };
    const editor = useEditor({
      extensions: composerExtensions(placeholder ? { placeholder } : {}),
      content: initialContent ?? EMPTY_DOC,
      immediatelyRender: true,
      shouldRerenderOnTransaction: false,
      autofocus: autoFocus ? 'end' : false,
      // Stored documents can hold content the schema does not allow: it is reduced, not thrown.
      enableContentCheck: false,
      editorProps: {
        attributes: {
          'aria-label': label,
          'aria-multiline': 'true',
          role: 'textbox',
          spellcheck: 'true',
          class: cn(
            'min-h-24 px-4 py-3 text-sm leading-relaxed text-fg caret-brand outline-none',
            '[&_p]:m-0 [&_ul]:list-disc [&_ul]:ps-6 [&_ol]:list-decimal [&_ol]:ps-6',
            '[&_blockquote]:border-s-2 [&_blockquote]:border-border-strong [&_blockquote]:ps-3 [&_blockquote]:text-fg-secondary',
            '[&_a]:text-accent [&_a]:underline [&_img]:inline-block [&_img]:max-w-full [&_img]:rounded-sm',
            '[&_img.ProseMirror-selectednode]:ring-2 [&_img.ProseMirror-selectednode]:ring-ring',
            '[&_.is-editor-empty:first-child]:before:pointer-events-none [&_.is-editor-empty:first-child]:before:float-start [&_.is-editor-empty:first-child]:before:h-0 [&_.is-editor-empty:first-child]:before:text-fg-faint [&_.is-editor-empty:first-child]:before:content-[attr(data-placeholder)]',
            contentClassName,
          ),
        },
        handleKeyDown: (_view, event) => callbacks.current.onShortcutKey?.(event) ?? false,
        handlePaste: (_view, event) => {
          const files = [...(event.clipboardData?.files ?? [])];
          if (files.length === 0 || !callbacks.current.onFiles) return false;
          event.preventDefault();
          callbacks.current.onFiles(files);
          return true;
        },
        handleDrop: (_view, event) => {
          const files = [...(event.dataTransfer?.files ?? [])];
          if (files.length === 0 || !callbacks.current.onFiles) return false;
          event.preventDefault();
          callbacks.current.onFiles(files);
          return true;
        },
      },
      onUpdate: ({ editor: e }) => callbacks.current.onChange?.(e.getJSON()),
    });

    React.useImperativeHandle(
      ref,
      (): ComposerEditorHandle => ({
        editor,
        focus: (position = 'end') => void editor?.commands.focus(position),
        getDoc: () => editor?.getJSON() ?? EMPTY_DOC,
        setContent: (content) => {
          editor?.commands.setContent(content, { emitUpdate: true });
        },
        insertContent: (content) => {
          editor?.chain().focus().insertContent(content).run();
        },
        insertImage: (image) => {
          editor
            ?.chain()
            .focus()
            .insertContent({
              type: 'image',
              attrs: { src: image.src, blobId: image.blobId, alt: image.alt ?? null },
            })
            .run();
        },
      }),
      [editor],
    );

    return (
      <div className={cn('flex min-h-0 flex-col', className)} data-testid={testId}>
        <EditorContent editor={editor} className="min-h-0 flex-1 overflow-y-auto" />
        {toolbar === 'selection' && editor ? (
          <BubbleMenu
            editor={editor}
            options={{ placement: 'top', offset: 6 }}
            data-testid="composer-bubble"
            className="z-50 rounded-lg border border-border bg-popover p-0.5 shadow-popover"
          >
            <Toolbar editor={editor} />
          </BubbleMenu>
        ) : null}
        {toolbar === true && editor ? (
          <div className="shrink-0 px-2 pb-1">
            <Toolbar editor={editor} />
          </div>
        ) : null}
      </div>
    );
  },
);
