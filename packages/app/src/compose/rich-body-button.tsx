// SPDX-License-Identifier: AGPL-3.0-only

// "Edit in the composer" for rich signatures and templates: a button and a dialog whose editor
// loads on demand.
import type { ComposeBody, StoredAttachment } from '@cophrase/contracts';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Skeleton,
} from '@cophrase/ui';
import { lazy, Suspense, useState } from 'react';
import { trustBlobOrigin } from './store.ts';

const RichBodyEditor = lazy(() =>
  import('./rich-body-editor.tsx').then((m) => ({ default: m.RichBodyEditor })),
);

export interface RichBodyButtonProps {
  /** "signature" or "template", for the dialog's wording. */
  kind: 'signature' | 'template';
  name: string;
  doc: Record<string, unknown> | null;
  html: string;
  attachments: readonly StoredAttachment[];
  onSave: (body: ComposeBody) => Promise<unknown>;
  'data-testid'?: string;
}

/** "Edit in the composer": opens the body in the composer's editor. */
export function RichBodyButton({ 'data-testid': testId, ...props }: RichBodyButtonProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        data-testid={testId}
        aria-label={`Open ${props.name} in the composer`}
        onClick={() => {
          trustBlobOrigin();
          setOpen(true);
        }}
      >
        Edit in the composer
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-2xl" data-testid="rich-body-dialog">
          <DialogHeader>
            <DialogTitle>{props.name}</DialogTitle>
            <DialogDescription>
              {props.kind === 'signature'
                ? 'Formatting, links and lists are kept as you see them.'
                : 'Variables such as {{recipient.first_name}} are filled in when you insert the template.'}
            </DialogDescription>
          </DialogHeader>
          {open ? (
            <Suspense fallback={<Skeleton className="h-40 w-full" />}>
              <RichBodyEditor {...props} onDone={() => setOpen(false)} />
            </Suspense>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
