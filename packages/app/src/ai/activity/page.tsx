// SPDX-License-Identifier: AGPL-3.0-only

// Activity: what AI did for you, newest first: runs with why they ran, what they changed (linked
// to the threads), label probabilities with Teach. Read-only. `ThreadActivityPanel` is the same
// log for one conversation, for the thread view to mount.
import { RUN_STATES, type ActivityPage as ActivityPageData } from '@cophrase/contracts';
import { AppHeader, Button, ErrorState, Notice, SkeletonRows } from '@cophrase/ui';
import { AiUnavailable } from '../settings/gate.tsx';
import { FieldSelect } from '../parts.tsx';
import { IconHistory } from '@tabler/icons-react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { activityPage, describeAiError, threadActivity } from '../settings/api.ts';
import { useAiAvailable, useAppLabels } from '../settings/data.ts';
import { STATE_TEXT } from './describe.ts';
import { ActivityEntryCard } from './entry.tsx';

function useLabelName() {
  const { labels } = useAppLabels();
  return (id: string) => labels.find((label) => label.id === id)?.name ?? 'A label';
}

function ActivityList({
  query,
  showThreads,
  empty,
}: {
  query: ReturnType<typeof useInfiniteQuery<ActivityPageData, Error>>;
  showThreads: boolean;
  empty: React.ReactNode;
}) {
  const labelName = useLabelName();
  if (query.isPending) return <SkeletonRows count={4} />;
  if (query.isError)
    return (
      <ErrorState
        data-testid="activity-error-state"
        title="Couldn’t load Activity"
        message={describeAiError(query.error)}
        onRetry={() => void query.refetch()}
      />
    );
  const entries = query.data.pages.flatMap((page) => page.runs);
  if (entries.length === 0) return <>{empty}</>;
  return (
    <>
      <ul className="-mx-3 flex flex-col gap-px" data-testid="activity-list">
        {entries.map((entry) => (
          <ActivityEntryCard
            key={entry.id}
            entry={entry}
            labelName={labelName}
            showThreads={showThreads}
          />
        ))}
      </ul>
      {query.hasNextPage ? (
        <div className="pt-2">
          <Button
            size="sm"
            variant="ghost"
            data-testid="activity-more"
            disabled={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          >
            Show older
          </Button>
        </div>
      ) : null}
    </>
  );
}

export function ActivityScreen() {
  const [state, setState] = useState('');
  const query = useInfiniteQuery({
    queryKey: ['ai', 'activity', state],
    queryFn: ({ pageParam }) => activityPage({ state, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
    refetchInterval: 15_000,
  });
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-gutter py-6">
      <div className="flex items-center gap-2">
        <p className="flex-1 text-ui text-fg-tertiary">
          Everything AI did for you, and why. Undo a change from its notice when it happens.
        </p>
        <FieldSelect
          quiet
          aria-label="Show"
          data-testid="activity-filter"
          value={state}
          onChange={(event) => setState(event.target.value)}
        >
          <option value="">Everything</option>
          {RUN_STATES.map((value) => (
            <option key={value} value={value}>
              {STATE_TEXT[value]}
            </option>
          ))}
        </FieldSelect>
      </div>
      <ActivityList
        query={query}
        showThreads
        empty={
          <Notice
            data-testid="activity-empty"
            icon={<IconHistory stroke={1.5} />}
            title="Nothing here yet"
          >
            When AI labels mail, writes a brief or an automation runs, it shows up here.
          </Notice>
        }
      />
    </div>
  );
}

/** The Activity route: AI's log, or a note on a server without AI. */
export function ActivityPage() {
  const available = useAiAvailable();
  return (
    <div className="flex min-h-full flex-col">
      <AppHeader title="Activity" />
      {available ? <ActivityScreen /> : <AiUnavailable loading={false} />}
    </div>
  );
}

/** What AI did on one conversation. Read-only; entries have Teach, and the thread is the page. */
export function ThreadActivityPanel({ threadId }: { threadId: string }) {
  const query = useInfiniteQuery({
    queryKey: ['ai', 'thread-activity', threadId],
    queryFn: ({ pageParam }) => threadActivity(threadId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
  });
  return (
    <div data-testid="thread-activity" className="flex flex-col gap-2">
      <ActivityList
        query={query}
        showThreads={false}
        empty={
          <p className="text-ui text-fg-tertiary" data-testid="thread-activity-empty">
            AI hasn’t done anything on this conversation.
          </p>
        }
      />
    </div>
  );
}
