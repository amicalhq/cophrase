// SPDX-License-Identifier: AGPL-3.0-only

// Cards for what AI wants to do: approval cards (the exact call, and for a send the recipients,
// subject and whole text), proposal rows and chips, and the small marks thread surfaces use
// (label provenance, "Draft by AI", the summary card). Presentational; all text is plain text.
import { IconAlertTriangle, IconCheck, IconSparkles, IconX } from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/button.tsx';

export type AiApprovalState = 'pending' | 'deciding' | 'approved' | 'denied' | 'failed' | 'expired';

export interface AiSendPreview {
  from: string | null;
  to: readonly string[];
  cc: readonly string[];
  bcc: readonly string[];
  subject: string;
  body: string;
  bodyTruncated: boolean;
  attachments: readonly { filename: string; size: string }[];
  /** Recipients highlighted as new (after the run read untrusted mail). */
  newRecipients: readonly string[];
  /** The model can't send it: the user sends it from the composer. */
  needsManualSend: boolean;
}

export interface AiApprovalCardProps extends Omit<React.ComponentProps<'div'>, 'title'> {
  title: string;
  /** What kind of action (Changes mail, Sends, ...). */
  effect: string;
  reason: string;
  /** The call's input, exactly as it would run (shown when there is no send preview). */
  inputText?: string | undefined;
  send?: AiSendPreview | undefined;
  state: AiApprovalState;
  expiresLabel?: string | undefined;
  onApprove?: () => void;
  onDeny?: () => void;
  /** Hidden when absent (never offered for a send). */
  onAlwaysAllow?: (() => void) | undefined;
  /** Needs-manual-send: opens the draft in the composer. */
  onOpenDraft?: (() => void) | undefined;
}

/** The bare address of `Name <address>` (or of a bare address), lowercase. */
function addressKey(shown: string): string {
  return (/<([^<>]+)>\s*$/.exec(shown)?.[1] ?? shown).trim().toLowerCase();
}

function Recipients({
  label,
  list,
  fresh,
}: {
  label: string;
  list: readonly string[];
  fresh: ReadonlySet<string>;
}) {
  if (list.length === 0) return null;
  return (
    <>
      <span className="text-fg-tertiary">{label}</span>
      <span className="flex min-w-0 flex-wrap gap-1">
        {list.map((address) =>
          fresh.has(addressKey(address)) ? (
            <span
              key={address}
              data-testid="ai-new-recipient"
              title="You haven’t written to this address in this thread"
              className="inline-flex items-center gap-1 rounded-md bg-destructive/10 px-1 font-medium text-destructive"
            >
              <IconAlertTriangle className="size-3" stroke={2} />
              {address}
            </span>
          ) : (
            <span key={address} className="break-all">
              {address}
            </span>
          ),
        )}
      </span>
    </>
  );
}

/** One call waiting for the user, shown exactly as it would run. */
export function AiApprovalCard({
  title,
  effect,
  reason,
  inputText,
  send,
  state,
  expiresLabel,
  onApprove,
  onDeny,
  onAlwaysAllow,
  onOpenDraft,
  className,
  ...props
}: AiApprovalCardProps) {
  const fresh = new Set((send?.newRecipients ?? []).map(addressKey));
  const open = state === 'pending' || state === 'failed';
  return (
    <div
      data-slot="ai-approval"
      data-state={state}
      className={cn(
        'flex flex-col gap-2 rounded-lg border border-border bg-panel p-3 text-sm',
        className,
      )}
      {...props}
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="font-medium text-fg">{title}</div>
          <div className="text-xs text-fg-tertiary">{reason}</div>
        </div>
        <span className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-xs text-fg-secondary">
          {effect}
        </span>
      </div>
      {send ? (
        <div className="flex flex-col gap-2" data-testid="ai-send-preview">
          <div className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-xs">
            {send.from ? (
              <>
                <span className="text-fg-tertiary">From</span>
                <span className="break-all">{send.from}</span>
              </>
            ) : null}
            <Recipients label="To" list={send.to} fresh={fresh} />
            <Recipients label="Cc" list={send.cc} fresh={fresh} />
            <Recipients label="Bcc" list={send.bcc} fresh={fresh} />
            <span className="text-fg-tertiary">Subject</span>
            <span className="break-words" data-testid="ai-send-subject">
              {send.subject || '(no subject)'}
            </span>
            {send.attachments.length > 0 ? (
              <>
                <span className="text-fg-tertiary">Files</span>
                <span>{send.attachments.map((a) => `${a.filename} (${a.size})`).join(', ')}</span>
              </>
            ) : null}
          </div>
          <div
            data-testid="ai-send-body"
            className="max-h-56 overflow-y-auto rounded-md bg-hover px-2.5 py-2 text-xs leading-relaxed break-words whitespace-pre-wrap"
          >
            {send.body}
          </div>
          {send.bodyTruncated ? (
            <div className="text-xs text-fg-tertiary" data-testid="ai-send-truncated">
              The preview above is shortened; the whole text is sent.
            </div>
          ) : null}
          {send.needsManualSend ? (
            <div
              data-testid="ai-needs-manual-send"
              className="flex items-center gap-2 rounded-md bg-hover px-2.5 py-2 text-xs text-fg-secondary"
            >
              <span className="min-w-0 flex-1">
                AI can’t send this draft (it has formatting or is too long). Review it and send it
                yourself.
              </span>
              {onOpenDraft ? (
                <Button size="xs" variant="outline" onClick={onOpenDraft}>
                  Open in composer
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : inputText ? (
        <pre
          data-testid="ai-call-input"
          className="max-h-40 overflow-auto rounded-md bg-hover px-2.5 py-2 font-mono text-xs break-words whitespace-pre-wrap text-fg-secondary"
        >
          {inputText}
        </pre>
      ) : null}
      {open ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {send?.needsManualSend ? null : (
            <Button size="sm" onClick={onApprove} data-testid="ai-approve">
              <IconCheck />
              {send ? 'Send' : 'Approve'}
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={onDeny} data-testid="ai-deny">
            <IconX />
            Deny
          </Button>
          {onAlwaysAllow ? (
            <Button size="sm" variant="ghost" onClick={onAlwaysAllow} data-testid="ai-always-allow">
              Always allow in this skill
            </Button>
          ) : null}
          {expiresLabel ? (
            <span className="ms-auto text-xs text-fg-tertiary">{expiresLabel}</span>
          ) : null}
        </div>
      ) : (
        <div className="text-xs text-fg-tertiary" data-testid="ai-approval-outcome" role="status">
          {state === 'deciding'
            ? 'Saving…'
            : state === 'approved'
              ? 'Approved'
              : state === 'denied'
                ? 'Denied'
                : 'Expired'}
        </div>
      )}
      {state === 'failed' ? (
        <div className="text-xs text-destructive">That didn’t work. Try again.</div>
      ) : null}
    </div>
  );
}

export interface AiProposalRowProps extends Omit<React.ComponentProps<'div'>, 'title'> {
  title: string;
  /** The thread it acts on (subject), when known. */
  subject?: string | undefined;
  /** A draft proposal's text. */
  preview?: string | undefined;
  /** Where it comes from ("From an automation", "From a skill run"). */
  source?: string | undefined;
  /** A note under the title (e.g. that it can't be undone). */
  note?: string | undefined;
  busy?: boolean;
  onAccept: () => void;
  onReject: () => void;
  onOpenThread?: (() => void) | undefined;
}

/** A suggested action in the dock's list. */
export function AiProposalRow({
  title,
  subject,
  preview,
  source,
  note,
  busy = false,
  onAccept,
  onReject,
  onOpenThread,
  className,
  ...props
}: AiProposalRowProps) {
  return (
    <div
      data-slot="ai-proposal"
      className={cn('flex flex-col gap-1.5 rounded-lg border border-border p-3 text-sm', className)}
      {...props}
    >
      <div className="font-medium text-fg">{title}</div>
      {source ? (
        <div className="text-xs text-fg-tertiary" data-slot="ai-proposal-source">
          {source}
        </div>
      ) : null}
      {note ? (
        <div className="text-xs text-fg-tertiary" data-slot="ai-proposal-note">
          {note}
        </div>
      ) : null}
      {subject ? (
        onOpenThread ? (
          <button
            type="button"
            onClick={onOpenThread}
            className="w-fit max-w-full truncate rounded text-left text-xs text-fg-secondary underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          >
            {subject}
          </button>
        ) : (
          <div className="truncate text-xs text-fg-secondary">{subject}</div>
        )
      ) : null}
      {preview ? (
        <div className="line-clamp-4 rounded-md bg-hover px-2.5 py-2 text-xs whitespace-pre-wrap text-fg-secondary">
          {preview}
        </div>
      ) : null}
      <div className="flex gap-1.5">
        <Button size="sm" disabled={busy} onClick={onAccept} data-testid="ai-proposal-accept">
          Accept
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={onReject}
          data-testid="ai-proposal-reject"
        >
          Dismiss
        </Button>
      </div>
    </div>
  );
}

export interface AiProposalChipProps extends React.ComponentProps<'div'> {
  label: string;
  busy?: boolean;
  onAccept: () => void;
  onReject: () => void;
}

/** A suggested action on a thread: "✦ Archive  ✓  ✕". */
export function AiProposalChip({
  label,
  busy = false,
  onAccept,
  onReject,
  className,
  ...props
}: AiProposalChipProps) {
  return (
    <div
      data-slot="ai-proposal-chip"
      className={cn(
        'inline-flex items-center gap-1 rounded-full border border-border bg-panel py-0.5 ps-2 pe-0.5 text-xs text-fg-secondary',
        className,
      )}
      {...props}
    >
      <IconSparkles className="size-3 text-fg-tertiary" stroke={1.75} />
      <span className="text-fg">{label}</span>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={`Accept: ${label}`}
        disabled={busy}
        onClick={onAccept}
      >
        <IconCheck />
      </Button>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={`Dismiss: ${label}`}
        disabled={busy}
        onClick={onReject}
      >
        <IconX />
      </Button>
    </div>
  );
}

/** "Draft by AI": marks content an AI run wrote. */
export function AiMark({
  children = 'Draft by AI',
  className,
  ...props
}: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="ai-mark"
      className={cn(
        'inline-flex items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 text-xs font-medium text-fg-secondary',
        className,
      )}
      {...props}
    >
      <IconSparkles className="size-3" stroke={1.75} />
      {children}
    </span>
  );
}

export interface AiCardProps extends Omit<React.ComponentProps<'div'>, 'title'> {
  title: React.ReactNode;
  actions?: React.ReactNode;
}

/** A titled AI result in the reader (the thread's summary). */
export function AiCard({ title, actions, children, className, ...props }: AiCardProps) {
  return (
    <div
      data-slot="ai-card"
      className={cn(
        'flex flex-col gap-2 rounded-lg border border-border bg-panel p-3 text-sm',
        className,
      )}
      {...props}
    >
      <div className="flex items-center gap-2">
        <IconSparkles className="size-4 text-fg-tertiary" stroke={1.75} />
        <div className="min-w-0 flex-1 text-xs font-medium text-fg-secondary">{title}</div>
        {actions}
      </div>
      {children}
    </div>
  );
}
