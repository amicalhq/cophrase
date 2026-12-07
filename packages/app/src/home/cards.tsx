// SPDX-License-Identifier: AGPL-3.0-only

// Home's cards, in a fixed order: the next event, the mail that needs the user, the latest
// brief. Each is a solid panel, frosted when Appearance turns glass on (`home-card`).
import { calendarLink, joinUrlOf } from '@cophrase/client';
import type { Label, ThreadSummary, UserSettingValue } from '@cophrase/contracts';
import { Button, cn, eventColor, Skeleton } from '@cophrase/ui';
import {
  IconCalendarEvent,
  IconInbox,
  IconNews,
  IconSparkles,
  IconVideo,
} from '@tabler/icons-react';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { briefTitle } from '../ai/briefs/page.tsx';
import { useAppLabels, useBriefs } from '../ai/settings/data.ts';
import { calendarFormat } from '../calendar/format.ts';
import { useTodayAgenda } from '../calendar/today-panel.tsx';
import { senderOf, useWaitingMail, type WaitingMail } from './waiting.ts';
import { AddressAvatar, threadBrandAllowed } from '../avatars/avatars.tsx';
import { mailStore } from '../mail/store.ts';

type HomeSetting = UserSettingValue<'home'>;

function HomeCard({
  title,
  icon,
  children,
  testId,
  footer,
}: {
  title: string;
  icon: ReactNode;
  children: ReactNode;
  testId: string;
  footer?: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      data-slot="home-card"
      data-testid={testId}
      className="home-card flex min-h-40 w-full min-w-0 flex-col rounded-xl p-4 text-left select-text sm:w-72"
    >
      <h2 className="flex items-center gap-1.5 text-xs font-medium text-fg-secondary">
        {icon}
        {title}
      </h2>
      <div className="mt-3 flex min-h-0 flex-1 flex-col">{children}</div>
      {footer ? <div className="mt-3 flex items-center gap-2">{footer}</div> : null}
    </section>
  );
}

const quietLink =
  'rounded-sm text-xs font-medium text-fg-secondary outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-focus';

function Quiet({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <p className="text-ui text-fg-secondary" data-testid={testId}>
      {children}
    </p>
  );
}

function Lines() {
  return (
    <div aria-hidden className="flex flex-col gap-2">
      <Skeleton className="h-3 w-3/4" />
      <Skeleton className="h-2.5 w-1/2" />
    </div>
  );
}

export function NextEventCard({ onLeave }: { onLeave: () => void }) {
  const { zone, items, next, byCalendar, entries, offline, loading } = useTodayAgenda();
  const item = items.find((i) => i.current) ?? next;
  let body: ReactNode;
  if (item) {
    const { instance } = item;
    const title = instance.busyOnly ? 'Busy' : instance.summary || '(No title)';
    const when = item.allDay
      ? 'All day'
      : `${calendarFormat.time(item.start)} – ${calendarFormat.time(item.end)}`;
    const color = eventColor(byCalendar.get(instance.calendarId)?.color ?? 'blue');
    const joinUrl = joinUrlOf(instance);
    body = (
      <div className="flex min-w-0 items-stretch gap-2.5" data-testid="home-next-event">
        <span aria-hidden className={cn('w-0.75 shrink-0 rounded-full', color.solid)} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="text-xs font-medium text-fg">{item.current ? 'Now' : 'Next'}</span>
          <Link
            to="/calendar"
            search={calendarLink(instance, zone)}
            onClick={onLeave}
            className="truncate rounded-sm text-sm font-medium text-fg outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus"
          >
            {title}
          </Link>
          <span className="text-xs text-fg-secondary tabular-nums">{when}</span>
          {instance.location && !instance.busyOnly ? (
            <span className="truncate text-xs text-fg-secondary">{instance.location}</span>
          ) : null}
          {joinUrl ? (
            <Button
              size="xs"
              className="mt-1 self-start"
              aria-label={`Join ${title}`}
              onClick={() => window.open(joinUrl, '_blank', 'noopener,noreferrer')}
            >
              <IconVideo stroke={1.75} />
              Join
            </Button>
          ) : null}
        </div>
      </div>
    );
  } else if (offline) {
    body = <Quiet testId="home-event-offline">Offline. Events show when you’re back.</Quiet>;
  } else if (loading) {
    body = <Lines />;
  } else if (entries.length === 0) {
    body = <Quiet testId="home-event-none">No calendar connected.</Quiet>;
  } else {
    body = <Quiet testId="home-event-empty">Nothing else on your calendar today.</Quiet>;
  }
  return (
    <HomeCard
      title="Next event"
      icon={<IconCalendarEvent className="size-3.5" stroke={1.75} />}
      testId="home-card-event"
      footer={
        <Link to="/calendar" onClick={onLeave} className={quietLink}>
          Open calendar
        </Link>
      }
    >
      {body}
    </HomeCard>
  );
}

/** The last sender's picture (a logo only for an authenticated sender outside Spam). */
function WaitingAvatar({ thread }: { thread: ThreadSummary }) {
  const last = thread.participants.at(-1);
  if (!last) return null;
  return (
    <AddressAvatar
      email={last.email}
      name={last.name}
      size={20}
      brandAllowed={threadBrandAllowed(thread, mailStore().systemLabels())}
      className="mt-0.5"
    />
  );
}

const SOURCE_LABEL: Record<WaitingMail['source'], string> = {
  priority: 'Priority',
  held: 'Since your check-in',
  people: 'Unread from people',
};

/** "Needs you". With AI, the priority label comes from the app labels (AI's own collection). */
export function NeedsYouCard({
  home,
  onLeave,
  ai,
}: {
  home: HomeSetting;
  onLeave: () => void;
  ai: boolean;
}) {
  return ai ? (
    <NeedsYouWithAi home={home} onLeave={onLeave} />
  ) : (
    <NeedsYouBody home={home} labels={NO_LABELS} onLeave={onLeave} />
  );
}

const NO_LABELS: Label[] = [];

function NeedsYouWithAi({ home, onLeave }: { home: HomeSetting; onLeave: () => void }) {
  const { labels } = useAppLabels();
  return <NeedsYouBody home={home} labels={labels} onLeave={onLeave} />;
}

function NeedsYouBody({
  home,
  labels,
  onLeave,
}: {
  home: HomeSetting;
  labels: readonly Label[];
  onLeave: () => void;
}) {
  const waiting = useWaitingMail(home, labels);
  const count = waiting.count;
  let body: ReactNode;
  if (waiting.failed) body = <Quiet testId="home-waiting-error">Couldn’t check your mail.</Quiet>;
  else if (count === undefined) body = <Lines />;
  else if (waiting.rows.length === 0) body = <Quiet>Nothing needs you right now.</Quiet>;
  else
    body = (
      <ul className="flex flex-col gap-1" aria-label="Mail that needs you">
        {waiting.rows.map((thread) => (
          <li key={thread.id} className="min-w-0" data-testid="home-waiting-row">
            <Link
              to="/"
              search={{ thread: thread.id }}
              onClick={onLeave}
              className="-mx-1.5 flex min-w-0 items-start gap-2.5 rounded-md px-1.5 py-1 text-ui outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-focus"
            >
              <WaitingAvatar thread={thread} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-medium text-fg">{senderOf(thread)}</span>
                <span className="truncate text-fg-secondary">
                  {thread.subject || '(no subject)'}
                </span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    );
  return (
    <HomeCard
      title="Needs you"
      icon={
        waiting.source === 'priority' ? (
          <IconSparkles className="size-3.5" stroke={1.75} />
        ) : (
          <IconInbox className="size-3.5" stroke={1.75} />
        )
      }
      testId="home-card-mail"
      footer={
        <>
          <span className="text-xs text-fg-secondary" data-testid="home-waiting-count">
            {count === undefined
              ? 'Checking your mail…'
              : count === 0
                ? 'Nothing waiting'
                : `${count} waiting`}
          </span>
          <span className="ml-auto text-xs text-fg-secondary" data-testid="home-waiting-source">
            {SOURCE_LABEL[waiting.source]}
          </span>
        </>
      }
    >
      {body}
    </HomeCard>
  );
}

/** Plain text from a brief's Markdown, for a short excerpt. */
export function briefExcerpt(markdown: string): string {
  return markdown
    .replace(/\[\^?\d+\]/g, '')
    .replace(/^#+\s*/gm, '')
    .replace(/[*_`>]/g, '')
    .replace(/^\s*[-+]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function BriefCard({ onLeave }: { onLeave: () => void }) {
  const { briefs, ready } = useBriefs();
  const latest = briefs.find((b) => b.kind === 'daily') ?? briefs[0];
  return (
    <HomeCard
      title="Latest brief"
      icon={<IconNews className="size-3.5" stroke={1.75} />}
      testId="home-card-brief"
      footer={
        <Link to="/briefs" onClick={onLeave} className={quietLink}>
          All briefs
        </Link>
      }
    >
      {latest ? (
        <Link
          to="/briefs"
          search={{ brief: latest.id }}
          onClick={onLeave}
          data-testid="home-brief"
          className="-mx-1.5 flex min-w-0 flex-col gap-1 rounded-md px-1.5 py-1 outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-focus"
        >
          <span className="text-ui font-medium text-fg">{briefTitle(latest)}</span>
          <span className="line-clamp-3 text-ui text-fg-secondary">
            {briefExcerpt(latest.content)}
          </span>
        </Link>
      ) : ready ? (
        <Quiet testId="home-brief-none">No brief yet. One arrives each morning.</Quiet>
      ) : (
        <Lines />
      )}
    </HomeCard>
  );
}
