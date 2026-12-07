// SPDX-License-Identifier: AGPL-3.0-only

// Calendar beside mail: the invitations feed, a Today window of its own (so the calendar
// screen's window is never moved by today's agenda), and the reads behind the invite card and
// the thread context chip.
import {
  createBesideMailApi,
  createCalendarInviteCollection,
  type BesideMailApi,
  type CalendarInstanceStore,
  type CalendarInviteCollection,
} from '@cophrase/client';
import type { CalendarInvite } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { useLiveQuery } from '@tanstack/react-db';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { serverConnection } from '../api.ts';
import { useCapabilities } from '../data.ts';
import { existingMailStore } from '../mail/store.ts';
import { createUnionCollection } from '../workspace/union-collection.ts';
import { apiFor, isMultiWorkspace, workspaceSet, type WorkspaceStores } from '../workspace/set.ts';
import { todayCalendarStore } from './store.ts';

interface BesideMail {
  api: BesideMailApi;
  invites: CalendarInviteCollection;
  today: CalendarInstanceStore;
}

let beside: BesideMail | undefined;

/** One workspace's invitations (several workspaces). */
function workspaceInvites(stores: WorkspaceStores): CalendarInviteCollection {
  return stores.get(
    'calendar-invites',
    () => {
      const invites = createCalendarInviteCollection(stores.api, {
        prefix: `calendar:${stores.organizationId}`,
        gcTime: 0,
      });
      void invites.preload();
      return invites;
    },
    (invites) => void invites.cleanup(),
  );
}

/**
 * Several workspaces: invitations merged, and each read asked in the workspace it is about (an
 * invite's, a thread's, a mailbox's). The default calendar is the first workspace's that has one,
 * the home first.
 */
function mergedBesideMail(): BesideMail {
  const set = workspaceSet();
  const invites = createUnionCollection({
    id: 'calendar-invite:all',
    getKey: (row: { id: string }) => row.id,
    sources: () =>
      set.entries().map((entry) => ({
        organizationId: entry.organizationId,
        collection: workspaceInvites(entry.stores) as never,
      })),
    subscribe: (listener) => set.subscribe(listener),
  }) as unknown as CalendarInviteCollection;
  const inviteOrg = (id: Id<'civ'>) =>
    (invites.state.get(id) as { organizationId?: string } | undefined)?.organizationId;
  const on = (organizationId: string | undefined) => createBesideMailApi(apiFor(organizationId));
  const api: BesideMailApi = {
    invite: (id) => on(inviteOrg(id)).invite(id),
    context: (threadId) =>
      on(existingMailStore()?.workspaces?.ofThread(threadId)).context(threadId),
    async defaultCalendar() {
      const answers = await Promise.all(
        set.entries().map((entry) =>
          createBesideMailApi(entry.api)
            .defaultCalendar()
            .catch(() => null),
        ),
      );
      return answers.find((id) => id !== null) ?? null;
    },
    connectCalendar: (mailboxId, client, redirectUri) =>
      on(existingMailStore()?.workspaces?.ofMailbox(mailboxId)).connectCalendar(
        mailboxId,
        client,
        redirectUri,
      ),
  };
  return { api, invites, today: todayCalendarStore() };
}

export function besideMail(): BesideMail {
  if (beside) return beside;
  if (isMultiWorkspace()) {
    beside = mergedBesideMail();
    return beside;
  }
  const { api } = serverConnection();
  const invites = createCalendarInviteCollection(api, { gcTime: 0 });
  void invites.preload();
  beside = { api: createBesideMailApi(api), invites, today: todayCalendarStore() };
  return beside;
}

/** The server offers calendar (the module is composed). */
export function useCalendarAvailable(): boolean {
  return useCapabilities().data?.capabilities.calendar !== undefined;
}

/** The invitation read from a message, if any (the `calendar_invite` feed, keyed by message). */
export function useMessageInvites(enabled: boolean): ReadonlyMap<Id<'msg'>, CalendarInvite> {
  // Invitations are few (one per invite message): the whole feed, indexed by message.
  const { data } = useLiveQuery({
    query: (q) => (enabled ? q.from({ invite: besideMail().invites }) : undefined),
  });
  return useMemo(() => new Map((data ?? []).map((invite) => [invite.messageId, invite])), [data]);
}

/** The invite card's detail, refetched when the invite or its linked event changes. */
export function useInviteDetail(
  invite: CalendarInvite | undefined,
  eventRevision: number | undefined,
) {
  return useQuery({
    queryKey: ['calendar', 'invite', invite?.id, invite?.revision, eventRevision],
    queryFn: () => besideMail().api.invite(invite!.id),
    enabled: invite !== undefined,
    staleTime: 15_000,
    retry: false,
  });
}

/** Events related to a thread (its invite UID, then its participants). */
export function useThreadContext(threadId: Id<'thr'>, enabled: boolean) {
  return useQuery({
    queryKey: ['calendar', 'context', threadId],
    queryFn: () => besideMail().api.context(threadId),
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}
