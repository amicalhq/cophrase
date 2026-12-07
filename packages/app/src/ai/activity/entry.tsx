// SPDX-License-Identifier: AGPL-3.0-only

// One Activity entry: what ran, why, what it changed (linked to its threads), each label's
// probability with Teach, and the run's tool calls and usage on demand. Read-only: there is no
// Undo here (an accepted proposal or approved call is undone from its own toast).
import type { ActivityEntry, LabelResult } from '@cophrase/contracts';
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
  Skeleton,
  toast,
} from '@cophrase/ui';
import { toolTitle } from '@cophrase/client';
import { IconChevronRight, IconMail } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { teachLabel } from '../labels/teach.ts';
import { describeAiError, runDetail } from '../settings/api.ts';
import {
  describeLabelResult,
  describeRun,
  labelResultMet,
  describeTrigger,
  STATE_TEXT,
  summarizeCommands,
} from './describe.ts';
import { aiErrorMessage } from '../../errors.ts';

const timeFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

function TeachMenu({ result, name }: { result: LabelResult; name: string }) {
  const [busy, setBusy] = useState(false);
  // Applied, or (in a preview) would have been: teaching says it shouldn't.
  const wrong = labelResultMet(result);
  const teach = (apply: boolean) => {
    setBusy(true);
    teachLabel({
      labelId: result.labelId,
      messageId: result.messageId,
      verdict: wrong ? 'no' : 'yes',
      apply,
    })
      .then(() =>
        toast.success(
          wrong
            ? `“${name}” will be less eager for mail like this`
            : `“${name}” will pick up mail like this`,
        ),
      )
      .catch((error: unknown) =>
        toast.error('Couldn’t teach the label', { description: describeAiError(error) }),
      )
      .finally(() => setBusy(false));
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            size="xs"
            variant="ghost"
            data-testid="teach"
            disabled={busy}
            aria-label={`Teach “${name}”`}
          />
        }
      >
        Teach
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuGroup>
          <DropdownMenuLabel>
            {wrong ? `This shouldn’t be “${name}”` : `This should be “${name}”`}
          </DropdownMenuLabel>
          <DropdownMenuItem data-testid="teach-apply" onClick={() => teach(true)}>
            {wrong ? 'Teach and remove the label' : 'Teach and add the label'}
          </DropdownMenuItem>
          <DropdownMenuItem data-testid="teach-example" onClick={() => teach(false)}>
            Just teach
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function RunDetail({ runId, organizationId }: { runId: string; organizationId?: string }) {
  const detail = useQuery({
    queryKey: ['ai', 'run', runId],
    queryFn: () => runDetail(runId, organizationId),
  });
  if (detail.isPending)
    return (
      <div aria-hidden className="flex flex-col gap-1.5 py-1" data-testid="run-detail-loading">
        <Skeleton className="h-2.5 w-40" />
        <Skeleton className="h-2.5 w-56" />
        <Skeleton className="h-2.5 w-24" />
      </div>
    );
  if (detail.isError)
    return (
      <p role="alert" className="text-xs text-destructive">
        Couldn’t load the details.
      </p>
    );
  const { toolCalls, usage } = detail.data;
  return (
    <div className="flex flex-col gap-1 text-xs text-fg-secondary" data-testid="run-detail">
      {toolCalls.length === 0 ? (
        <span className="text-fg-tertiary">No tools were used.</span>
      ) : (
        <ul className="flex flex-col gap-0.5">
          {toolCalls.map((call) => (
            <li key={call.callId}>
              {toolTitle(call.toolKey)}:{' '}
              {
                {
                  ran: 'ran',
                  pending: 'waiting for you',
                  approved: 'you approved',
                  denied: 'you declined',
                }[call.outcome]
              }
            </li>
          ))}
        </ul>
      )}
      {detail.data.model ? (
        // A provider that picks its own model reports its own label here, never a vendor model.
        <span data-testid="run-model">Ran on {detail.data.model}</span>
      ) : null}
      {detail.data.promptLayers?.includes('organization_instruction') ? (
        <span data-testid="run-workspace-instructions">
          Included your workspace’s instructions.
        </span>
      ) : null}
      <span className="text-fg-tertiary">
        {usage.calls} {usage.calls === 1 ? 'call' : 'calls'}, {usage.inputTokens.toLocaleString()}{' '}
        tokens in, {usage.outputTokens.toLocaleString()} out
      </span>
    </div>
  );
}

/**
 * A run's error code as shown: the code in words, or a sentence where the code alone would say
 * nothing useful (a provider source failing on the server's side).
 */
export function runErrorText(code: string): string {
  return code === 'source_unavailable' ? aiErrorMessage(code) : code.replaceAll('_', ' ');
}

/** How many label results and threads show before "Show all". */
const LABEL_RESULTS_SHOWN = 3;
const THREADS_SHOWN = 4;

const STATE_VARIANT: Record<ActivityEntry['state'], 'secondary' | 'destructive' | 'warning'> = {
  running: 'secondary',
  waiting_for_approval: 'warning',
  succeeded: 'secondary',
  failed: 'destructive',
  cancelled: 'secondary',
};

export function ActivityEntryCard({
  entry,
  labelName,
  showThreads = true,
}: {
  entry: ActivityEntry;
  labelName: (id: string) => string;
  showThreads?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [allResults, setAllResults] = useState(false);
  const [allThreads, setAllThreads] = useState(false);
  const threads = allThreads ? entry.threads : entry.threads.slice(0, THREADS_SHOWN);
  const changes = summarizeCommands(entry.commands);
  const results = entry.labelResults;
  const shown = allResults ? results : results.slice(0, LABEL_RESULTS_SHOWN);
  const subjects = new Map(entry.threads.map((thread) => [thread.id, thread.subject]));
  return (
    <li
      data-testid="activity-entry"
      data-run={entry.id}
      data-state={entry.state}
      className="flex flex-col gap-1.5 rounded-md px-3 py-2.5 hover:bg-hover/60"
    >
      <div className="flex items-baseline gap-2">
        <span className="min-w-0 truncate text-ui font-medium text-fg" data-testid="activity-what">
          {describeRun(entry)}
        </span>
        <span
          className="min-w-0 flex-1 truncate text-xs text-fg-tertiary"
          data-testid="activity-trigger"
        >
          {describeTrigger(entry.trigger)}
        </span>
        <Badge
          variant={STATE_VARIANT[entry.state]}
          className="self-center"
          data-testid="activity-state"
        >
          {STATE_TEXT[entry.state]}
        </Badge>
        <time dateTime={entry.startedAt} className="shrink-0 text-xs text-fg-tertiary tabular-nums">
          {timeFormat.format(new Date(entry.startedAt))}
        </time>
      </div>
      {changes.length > 0 ? (
        <div className="text-ui text-fg-secondary" data-testid="activity-changes">
          {changes.join(' · ')}
        </div>
      ) : null}
      {results.length > 0 ? (
        <ul className="flex flex-col" data-testid="activity-labels">
          {shown.map((result) => {
            const name = labelName(result.labelId);
            const canTeach = result.status !== 'failed' && result.p !== null;
            const subject = result.threadId ? subjects.get(result.threadId) : undefined;
            return (
              <li
                key={`${result.messageId}:${result.labelId}`}
                data-testid="activity-label-result"
                data-met={labelResultMet(result)}
                className="flex min-h-7 items-center gap-2 text-ui"
              >
                {subject !== undefined ? (
                  <span className="max-w-1/2 shrink-0 truncate text-fg">
                    {subject || '(no subject)'}
                  </span>
                ) : null}
                <span className="min-w-0 flex-1 truncate text-fg-tertiary">
                  {describeLabelResult(result, name)}
                </span>
                {canTeach ? <TeachMenu result={result} name={name} /> : null}
              </li>
            );
          })}
          {results.length > LABEL_RESULTS_SHOWN ? (
            <li>
              <Button
                size="xs"
                variant="ghost"
                className="-ms-2"
                data-testid="activity-labels-more"
                aria-expanded={allResults}
                onClick={() => setAllResults((all) => !all)}
              >
                {allResults ? 'Show fewer' : `Show all ${results.length}`}
              </Button>
            </li>
          ) : null}
        </ul>
      ) : null}
      {showThreads && entry.threads.length > 0 && results.length === 0 ? (
        <ul className="flex flex-wrap gap-1" data-testid="activity-threads">
          {threads.map((thread) => (
            <li key={thread.id} className="max-w-full">
              <Link
                to="/"
                search={{ thread: thread.id }}
                data-testid="activity-thread"
                className="inline-flex h-6 max-w-full items-center gap-1 rounded-md bg-hover px-2 text-xs text-fg-secondary hover:bg-selected hover:text-fg"
              >
                <IconMail aria-hidden className="size-3.5 shrink-0" stroke={1.75} />
                <span className="truncate">{thread.subject || '(no subject)'}</span>
              </Link>
            </li>
          ))}
          {entry.threads.length > THREADS_SHOWN ? (
            <li>
              <Button
                size="xs"
                variant="ghost"
                data-testid="activity-threads-more"
                aria-expanded={allThreads}
                onClick={() => setAllThreads((all) => !all)}
              >
                {allThreads ? 'Show fewer' : `${entry.threads.length - THREADS_SHOWN} more`}
              </Button>
            </li>
          ) : null}
        </ul>
      ) : null}
      {entry.errorCode ? (
        <div className="text-ui text-destructive" data-testid="activity-error">
          Stopped: {runErrorText(entry.errorCode)}
        </div>
      ) : null}
      <details
        className="group/details text-xs"
        data-testid="activity-details"
        onToggle={(event) => setOpen(event.currentTarget.open)}
      >
        <summary className="w-fit cursor-pointer list-none text-fg-tertiary hover:text-fg-secondary">
          <span className="inline-flex items-center gap-1">
            <IconChevronRight
              aria-hidden
              className="size-3 transition-transform group-open/details:rotate-90"
              stroke={1.75}
            />
            Details
          </span>
        </summary>
        <div className="ps-4 pt-1">
          {open ? (
            <RunDetail
              runId={entry.id}
              organizationId={(entry as { organizationId?: string }).organizationId}
            />
          ) : null}
        </div>
      </details>
    </li>
  );
}
