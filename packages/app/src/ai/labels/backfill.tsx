// SPDX-License-Identifier: AGPL-3.0-only

// Label past mail ("backfill"): the user picks how far back, sees how many messages AI would be
// asked about, and confirms that count before anything is sent to the provider.
import {
  AI_COMMANDS,
  AI_LIMITS,
  BackfillLabelResult,
  type BackfillEstimate,
  type Label,
} from '@cophrase/contracts';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  toast,
} from '@cophrase/ui';
import { FieldSelect } from '../parts.tsx';
import { useEffect, useState } from 'react';
import { describeAiError, runAiCommand } from '../settings/api.ts';

const RANGES = [
  { days: 7, label: 'The last week' },
  { days: 14, label: 'The last 2 weeks' },
  { days: 30, label: 'The last month' },
  { days: 90, label: 'The last 3 months' },
] as const;

export function estimateText(estimate: BackfillEstimate): string {
  if (estimate.messages === 0) return 'There is no mail in that range to label.';
  const messages = estimate.messages === 1 ? '1 message' : `${estimate.messages} messages`;
  const labels =
    estimate.labelsAsked === 1 ? 'your 1 AI label' : `your ${estimate.labelsAsked} AI labels`;
  const over =
    estimate.messages > AI_LIMITS.backfillMaxMessages
      ? ` Only the newest ${AI_LIMITS.backfillMaxMessages.toLocaleString()} are labeled.`
      : '';
  return `AI will read ${messages} and ask about ${labels} for each, using your provider’s tokens.${over}`;
}

/** The count the user confirms (the estimate, at most the backfill limit). */
export function confirmedCount(estimate: BackfillEstimate): number {
  return Math.min(estimate.messages, AI_LIMITS.backfillMaxMessages);
}

export function BackfillDialog({
  label,
  open,
  onOpenChange,
}: {
  label: Label;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [days, setDays] = useState<number>(14);
  const [estimate, setEstimate] = useState<BackfillEstimate | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [started, setStarted] = useState<number | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setEstimate(null);
    setError(null);
    setStarted(null);
    runAiCommand(AI_COMMANDS.backfillLabel, { labelId: label.id, days, estimateOnly: true })
      .then((raw) => {
        if (cancelled) return;
        const result = BackfillLabelResult.parse(raw);
        if (result.status === 'estimate') setEstimate(result.estimate);
      })
      .catch((failure: unknown) => {
        if (!cancelled) setError(describeAiError(failure));
      });
    return () => {
      cancelled = true;
    };
  }, [open, label.id, days]);

  const confirm = async () => {
    if (!estimate || estimate.messages === 0) return;
    setBusy(true);
    setError(null);
    try {
      const raw = await runAiCommand(AI_COMMANDS.backfillLabel, {
        labelId: label.id,
        days,
        confirmedMessages: confirmedCount(estimate),
      });
      const result = BackfillLabelResult.parse(raw);
      if (result.status === 'started') {
        setStarted(result.messages);
        toast.success('Labeling past mail');
      }
    } catch (failure) {
      setError(describeAiError(failure));
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    try {
      await runAiCommand(AI_COMMANDS.cancelBackfill, { labelId: label.id });
      toast.message('Stopped labeling past mail');
      onOpenChange(false);
    } catch (failure) {
      setError(describeAiError(failure));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="backfill-dialog">
        <DialogHeader>
          <DialogTitle>Label past mail with “{label.name}”</DialogTitle>
          <DialogDescription>
            Mail that arrives from now on is labeled automatically. This also labels mail you
            already have. It doesn’t trigger automations.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <FieldSelect
            aria-label="How far back"
            data-testid="backfill-days"
            className="w-56"
            value={String(days)}
            disabled={started !== null}
            onChange={(event) => setDays(Number(event.target.value))}
          >
            {RANGES.map((range) => (
              <option key={range.days} value={range.days}>
                {range.label}
              </option>
            ))}
          </FieldSelect>
          {started !== null ? (
            <p role="status" data-testid="backfill-started" className="text-sm text-fg-secondary">
              Labeling {started === 1 ? '1 message' : `${started} messages`} in the background.
            </p>
          ) : estimate ? (
            <p
              role="status"
              data-testid="backfill-estimate"
              data-messages={estimate.messages}
              className="text-sm text-fg-secondary"
            >
              {estimateText(estimate)}
            </p>
          ) : error ? null : (
            <p className="text-sm text-fg-tertiary">Counting mail…</p>
          )}
          {error ? (
            <p role="alert" data-testid="backfill-error" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          {started !== null ? (
            <>
              <Button variant="ghost" data-testid="backfill-stop" onClick={() => void stop()}>
                Stop
              </Button>
              <Button onClick={() => onOpenChange(false)}>Done</Button>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button
                data-testid="backfill-confirm"
                disabled={busy || !estimate || estimate.messages === 0}
                onClick={() => void confirm()}
              >
                {estimate && estimate.messages > 0
                  ? `Label ${confirmedCount(estimate)} ${confirmedCount(estimate) === 1 ? 'message' : 'messages'}`
                  : 'Label mail'}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
