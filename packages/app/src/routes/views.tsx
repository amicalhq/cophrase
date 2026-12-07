// SPDX-License-Identifier: AGPL-3.0-only

// Route pages for the Inbox (with split tabs), saved views and the built-in Done, Snoozed and
// Screener views.
import { foldLabelName } from '@cophrase/client';
import type { Id } from '@cophrase/ids';
import { Notice, SkeletonRows } from '@cophrase/ui';
import { Navigate } from '@tanstack/react-router';
import { LabelPresetsMenu } from '../ai/labels/presets-menu.tsx';
import {
  SplitTabs,
  useInboxTabs,
  usePresetView,
  useViews,
  ViewActions,
  type PresetRoute,
} from '../mail/views.tsx';
import { filtersActive, type MailFilters } from '../mail/filters.ts';
import { useLabels } from '../mail/hooks.ts';
import { MergedLabelActions } from '../mail/merged-labels.tsx';
import { MailPage } from './mail.tsx';

export function InboxPage({
  mailboxId,
  threadId,
  tab,
  filters,
}: {
  mailboxId: Id<'mbx'> | undefined;
  threadId: Id<'thr'> | undefined;
  tab: string | undefined;
  filters: MailFilters;
}) {
  const tabs = useInboxTabs();
  // Split tabs are for the unified Inbox; one mailbox's inbox lists all of it, and filters
  // apply to the whole Inbox, so the tabs step aside while any is set.
  if (mailboxId || tabs.length === 0 || filtersActive(filters)) {
    return (
      <MailPage
        view="inbox"
        mailboxId={mailboxId}
        threadId={threadId}
        filters={filters}
        actions={<LabelPresetsMenu />}
      />
    );
  }
  const active = tabs.find((t) => t.id === tab) ?? tabs[0]!;
  return (
    <MailPage
      view={active.view}
      filterView="inbox"
      threadId={threadId}
      title="Inbox"
      actions={<LabelPresetsMenu />}
      header={<SplitTabs tabs={tabs} active={active.id} />}
    />
  );
}

export function SavedViewPage({
  viewId,
  mailboxId,
  threadId,
}: {
  viewId: string;
  mailboxId: Id<'mbx'> | undefined;
  threadId: Id<'thr'> | undefined;
}) {
  const { views, ready } = useViews();
  const view = views.find((v) => v.id === viewId);
  if (!view) {
    if (!ready) return <SkeletonRows count={8} className="pt-1" />;
    return (
      <Notice data-testid="view-missing" title="This view no longer exists">
        It may have been deleted elsewhere.
      </Notice>
    );
  }
  return (
    <MailPage
      view={`view:${view.id}`}
      mailboxId={mailboxId}
      threadId={threadId}
      title={view.name}
      actions={<ViewActions view={view} />}
    />
  );
}

export function PresetViewPage({
  preset,
  mailboxId,
  threadId,
}: {
  preset: PresetRoute;
  mailboxId: Id<'mbx'> | undefined;
  threadId: Id<'thr'> | undefined;
}) {
  const { ready } = useViews();
  const view = usePresetView(preset);
  if (!view) {
    if (!ready) return <SkeletonRows count={8} className="pt-1" />;
    return <Navigate to="/" replace />;
  }
  return (
    <MailPage
      view={`view:${view.id}`}
      mailboxId={mailboxId}
      threadId={threadId}
      title={view.name}
    />
  );
}

/**
 * An app label merged by name across workspaces: the list of every workspace's label of that
 * name (the home's spelling first). Lists merge it by name, so any one of the labels names it.
 */
export function LabelByNamePage({
  name,
  mailboxId,
  threadId,
  filters,
}: {
  name: string;
  mailboxId: Id<'mbx'> | undefined;
  threadId: Id<'thr'> | undefined;
  filters: MailFilters;
}) {
  const labels = useLabels();
  const folded = foldLabelName(name);
  const label = labels.find((l) => l.source === 'app' && foldLabelName(l.name) === folded);
  if (!label) {
    if (labels.length === 0) return <SkeletonRows count={8} className="pt-1" />;
    return (
      <Notice data-testid="label-missing" title="This label no longer exists">
        It may have been renamed or deleted.
      </Notice>
    );
  }
  return (
    <MailPage
      view={`label:${label.id}`}
      mailboxId={mailboxId}
      threadId={threadId}
      filters={filters}
      title={label.name}
      actions={<MergedLabelActions name={label.name} />}
    />
  );
}
