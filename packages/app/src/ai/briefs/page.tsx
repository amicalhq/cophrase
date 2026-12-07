// SPDX-License-Identifier: AGPL-3.0-only

// Briefs: the daily briefs AI wrote, newest first. A brief opens from the list, or straight from
// its notification (`/briefs?brief=<id>`), and is marked read when opened.
import { AI_COMMANDS, type AiBrief } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { citationThread } from '@cophrase/client';
import { AiCitationChip, AppHeader, buttonVariants, Notice, SkeletonRows } from '@cophrase/ui';
import { IconNews } from '@tabler/icons-react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect } from 'react';
import { briefApi, briefWorkspace } from './workspace.ts';
import { asLink, settingsTarget } from '../../workspace/settings-links.ts';
import { useAiAvailable, useBriefs } from '../settings/data.ts';
import { mailStore } from '../../mail/store.ts';
import { openThreadIn } from '../../notifications/web-notifier.tsx';
import { BriefMarkdown, citationLabel } from './markdown.tsx';
import { MeetingPrepEvent } from '../automations/meeting-prep.tsx';
import { AiSetupNotice, AiUnavailable } from '../settings/gate.tsx';

export interface BriefsSearch {
  brief?: Id<'brf'> | undefined;
}

export function validateBriefsSearch(search: Record<string, unknown>): BriefsSearch {
  const brief = search.brief;
  return {
    brief:
      typeof brief === 'string' && /^brf_[0-9a-z]{26}$/.test(brief)
        ? (brief as Id<'brf'>)
        : undefined,
  };
}

const dayFormat = new Intl.DateTimeFormat(undefined, {
  weekday: 'long',
  month: 'short',
  day: 'numeric',
});
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

export function briefTitle(brief: AiBrief): string {
  const day = dayFormat.format(new Date(brief.createdAt));
  return brief.kind === 'meeting_prep' ? `Meeting prep · ${day}` : day;
}

/** The brief's citations as numbered chips (marker `n` in the text is chip `n`), each opening its thread. */
function Sources({ brief }: { brief: AiBrief }) {
  const navigate = useNavigate();
  const store = mailStore();
  if (brief.citations.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5 pt-2" data-testid="brief-sources">
      <span className="text-xs font-medium text-fg-tertiary">Sources</span>
      <ul className="flex flex-wrap gap-1">
        {brief.citations.map((citation, index) => {
          const threadId = citationThread(citation);
          return (
            <li key={index} className="max-w-full">
              <AiCitationChip
                data-testid="brief-source"
                number={index + 1}
                label={citationLabel(citation, (id) => store.threads.get(id as Id<'thr'>)?.subject)}
                disabled={!threadId}
                onClick={() => threadId && openThreadIn(navigate, threadId, briefWorkspace(brief))}
              />
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function BriefDetail({ brief }: { brief: AiBrief }) {
  // Marked read in the brief's own workspace (several workspaces).
  const api = briefApi(brief);
  useEffect(() => {
    if (brief.readAt !== null) return;
    void api.commands
      .send({ type: AI_COMMANDS.markBriefsRead, payload: { ids: [brief.id] } })
      .catch(() => {});
  }, [api, brief.id, brief.readAt]);
  return (
    <article
      data-testid="brief"
      data-brief={brief.id}
      className="mx-auto flex w-full max-w-2xl flex-col gap-5 px-gutter py-6 md:py-10"
    >
      <header className="flex flex-col gap-0.5">
        <h2 className="text-xl font-semibold tracking-tight text-fg">{briefTitle(brief)}</h2>
        <p className="text-ui text-fg-tertiary">
          Written {timeFormat.format(new Date(brief.createdAt))}
        </p>
      </header>
      <MeetingPrepEvent brief={brief} />
      <BriefMarkdown content={brief.content} citations={brief.citations.length} />
      <Sources brief={brief} />
    </article>
  );
}

function BriefsBody({ selected }: { selected: Id<'brf'> | undefined }) {
  const { briefs, ready } = useBriefs();
  const navigate = useNavigate();
  if (!ready) return <SkeletonRows count={4} className="pt-1" />;
  if (briefs.length === 0)
    return (
      <Notice data-testid="briefs-empty" icon={<IconNews stroke={1.5} />} title="No briefs yet">
        <p>A brief summarizes what needs you. Set up a daily one and it shows up here.</p>
        <Link
          {...asLink(settingsTarget('daily-brief'))}
          className={buttonVariants({ className: 'mt-3', size: 'sm' })}
        >
          Set up the daily brief
        </Link>
      </Notice>
    );
  const current = briefs.find((b) => b.id === selected) ?? briefs[0]!;
  const missing = selected !== undefined && !briefs.some((b) => b.id === selected);
  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      <nav aria-label="Briefs" className="shrink-0 md:w-56">
        <ul className="flex gap-1 overflow-x-auto p-2 md:flex-col md:overflow-visible">
          {briefs.map((brief) => (
            <li key={brief.id}>
              <button
                type="button"
                data-testid="brief-item"
                data-unread={brief.readAt === null}
                aria-current={brief.id === current.id ? 'true' : undefined}
                className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-start text-ui whitespace-nowrap text-fg-secondary hover:bg-hover aria-current:bg-selected aria-current:text-fg"
                onClick={() =>
                  void navigate({ to: '/briefs', search: { brief: brief.id } as never })
                }
              >
                <span
                  aria-hidden
                  className={`size-1.5 rounded-full ${brief.readAt === null ? 'bg-primary' : 'bg-transparent'}`}
                />
                <span className={brief.readAt === null ? 'font-medium text-fg' : ''}>
                  {briefTitle(brief)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </nav>
      <div className="min-w-0 flex-1 overflow-y-auto">
        {missing ? (
          <p className="px-gutter pt-3 text-ui text-fg-tertiary" data-testid="brief-missing">
            That brief is no longer available. Showing the latest.
          </p>
        ) : null}
        <BriefDetail key={current.id} brief={current} />
      </div>
    </div>
  );
}

export function BriefsPage({ brief }: { brief: Id<'brf'> | undefined }) {
  const available = useAiAvailable();
  return (
    <div className="flex h-full min-h-0 flex-col">
      <AppHeader title="Briefs" />
      {available ? (
        <>
          <AiSetupNotice compact className="mx-gutter mt-3" />
          <BriefsBody selected={brief} />
        </>
      ) : (
        <AiUnavailable loading={false} />
      )}
    </div>
  );
}
