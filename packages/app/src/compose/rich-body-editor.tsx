// SPDX-License-Identifier: AGPL-3.0-only

// Rich editing of a signature or template body with the composer's editor (the settings screens
// edit plain text themselves and hand anything richer here). Saves the editor document with its
// email-safe HTML and text. Loaded on demand (the editor is a separate chunk).
import type { ComposeBody, DraftAttachment, StoredAttachment } from '@cophrase/contracts';
import { Button, DialogFooter, toast } from '@cophrase/ui';
import { ComposerEditor, type ComposerEditorHandle } from '@cophrase/ui/composer';
import { useRef, useState } from 'react';
import { serializeBody } from './store.ts';
import { userMessage } from '../errors.ts';

export interface RichBodyEditorProps {
  kind: 'signature' | 'template';
  name: string;
  doc: Record<string, unknown> | null;
  html: string;
  attachments: readonly StoredAttachment[];
  onSave: (body: ComposeBody) => Promise<unknown>;
  onDone: () => void;
}

function asDraftAttachments(list: readonly StoredAttachment[]): DraftAttachment[] {
  return list.map((a) => ({ ...a }));
}

export function RichBodyEditor({
  kind,
  name,
  doc,
  html,
  attachments,
  onSave,
  onDone,
}: RichBodyEditorProps) {
  const [busy, setBusy] = useState(false);
  const editorRef = useRef<ComposerEditorHandle>(null);
  const save = async () => {
    const current = editorRef.current?.getDoc() ?? null;
    const serialized = serializeBody(current, asDraftAttachments(attachments));
    setBusy(true);
    try {
      await onSave({ doc: current, html: serialized.html, text: serialized.text });
      onDone();
    } catch (error) {
      toast.error(`Couldn’t save the ${kind}`, {
        description: userMessage(error),
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="rounded-lg border border-border">
        <ComposerEditor
          ref={editorRef}
          label={`${name} text`}
          initialContent={doc ?? (html || null)}
          autoFocus
          contentClassName="min-h-40 max-h-96"
        />
      </div>
      <DialogFooter>
        <Button variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button onClick={() => void save()} disabled={busy}>
          Save
        </Button>
      </DialogFooter>
    </>
  );
}
