// SPDX-License-Identifier: AGPL-3.0-only

// The label editor's preview: recent mail classified for one AI label, with the model's
// probability and a tick or cross per message. Each tick or cross teaches the label (adds an
// example the next question carries).
import type { Label, LabelPreview } from '@cophrase/contracts';
import { Badge, Button, SkeletonRows, toast } from '@cophrase/ui';
import { IconCheck, IconX } from '@tabler/icons-react';
import { useState } from 'react';
import { describeAiError, labelPreview } from '../settings/api.ts';
import { refusalInfo } from '../../command-error.ts';
import { teachLabel } from './teach.ts';

type Item = LabelPreview['items'][number];

export function percent(p: number | null): string {
  return p === null ? 'No answer' : `${Math.round(p * 100)}%`;
}

/** Plain text for a refused preview (AI paused, at its limit, not set up). */
export function previewError(error: unknown): string {
  const { code } = refusalInfo(error);
  if (code === 'conflict')
    return 'AI is paused or at today’s limit, so there is nothing to preview. Resume it first.';
  return describeAiError(error);
}

export function PreviewRow({
  item,
  threshold,
  taught,
  onTeach,
}: {
  item: Item;
  threshold: number;
  taught: 'yes' | 'no' | undefined;
  onTeach: (verdict: 'yes' | 'no') => void;
}) {
  const would = item.p !== null && item.p >= threshold;
  return (
    <li
      data-testid="preview-row"
      data-message={item.messageId}
      className="flex min-h-11 items-center gap-3 rounded-md px-2 py-1.5 hover:bg-hover"
    >
      <div className="min-w-0 flex-1">
        <div className="truncate text-ui font-medium text-fg">{item.subject || '(no subject)'}</div>
        <div className="truncate text-xs text-fg-tertiary">{item.from}</div>
      </div>
      <span
        data-testid="preview-p"
        className="min-w-10 shrink-0 text-end text-xs whitespace-nowrap text-fg-tertiary tabular-nums"
      >
        {percent(item.p)}
      </span>
      <Badge
        variant={would ? 'secondary' : 'outline'}
        className="w-20"
        data-testid="preview-verdict"
      >
        {would ? 'Labeled' : 'Not labeled'}
      </Badge>
      <div className="flex items-center gap-0.5" role="group" aria-label="Teach this label">
        <Button
          size="icon-sm"
          variant={taught === 'yes' ? 'secondary' : 'ghost'}
          aria-label="Yes, this should have the label"
          aria-pressed={taught === 'yes'}
          data-testid="preview-yes"
          onClick={() => onTeach('yes')}
        >
          <IconCheck aria-hidden />
        </Button>
        <Button
          size="icon-sm"
          variant={taught === 'no' ? 'secondary' : 'ghost'}
          aria-label="No, this shouldn’t have the label"
          aria-pressed={taught === 'no'}
          data-testid="preview-no"
          onClick={() => onTeach('no')}
        >
          <IconX aria-hidden />
        </Button>
      </div>
    </li>
  );
}

export function LabelPreviewPanel({
  label,
  threshold,
  stale,
}: {
  label: Label;
  threshold: number;
  /** The editor has changes the preview would not use (save first). */
  stale: boolean;
}) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [taught, setTaught] = useState<Record<string, 'yes' | 'no'>>({});

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      setItems((await labelPreview(label.id)).items);
      setTaught({});
    } catch (failure) {
      setItems(null);
      setError(previewError(failure));
    } finally {
      setLoading(false);
    }
  };

  const teach = (item: Item, verdict: 'yes' | 'no') => {
    setTaught((current) => ({ ...current, [item.messageId]: verdict }));
    teachLabel({
      labelId: label.id,
      messageId: item.messageId,
      verdict,
      apply: false,
    }).catch((failure: unknown) => {
      setTaught((current) => {
        const { [item.messageId]: _removed, ...rest } = current;
        return rest;
      });
      toast.error('Couldn’t teach the label', { description: describeAiError(failure) });
    });
  };

  return (
    <div className="flex flex-col gap-2 pt-2" data-testid="label-preview">
      <div className="flex items-center gap-3">
        <h3 className="flex-1 text-ui font-medium text-fg">Preview</h3>
        {stale ? (
          <span className="text-xs text-fg-tertiary">Save your changes to preview them.</span>
        ) : null}
        <Button
          size="sm"
          variant="outline"
          data-testid="preview-run"
          disabled={loading || stale}
          onClick={() => void load()}
        >
          {items ? 'Preview again' : 'Preview on recent mail'}
        </Button>
      </div>
      {loading ? <SkeletonRows count={3} className="px-0" /> : null}
      {error ? (
        <p role="alert" data-testid="preview-error" className="text-ui text-destructive">
          {error}
        </p>
      ) : null}
      {items && items.length === 0 ? (
        <p className="text-ui text-fg-tertiary" data-testid="preview-empty">
          No recent mail to preview.
        </p>
      ) : null}
      {items && items.length > 0 && !loading ? (
        <>
          <p className="text-xs text-fg-tertiary">
            Tick mail that should have this label and cross mail that shouldn’t. Each answer is kept
            as an example.
          </p>
          <ul className="-mx-2 flex flex-col gap-px">
            {items.map((item) => (
              <PreviewRow
                key={item.messageId}
                item={item}
                threshold={threshold}
                taught={taught[item.messageId]}
                onTeach={(verdict) => teach(item, verdict)}
              />
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}
