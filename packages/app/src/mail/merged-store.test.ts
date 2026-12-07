// SPDX-License-Identifier: AGPL-3.0-only

// The mail store with two workspaces, over two fake servers behind one transport (routed by the
// workspace header, events stamped with their workspace): the unified inbox interleaves both by
// date with summed counts, rows carry their workspace, a thread is read from and triaged in its
// own workspace, and search covers both.
import { mergeByDate } from '@cophrase/client';
import { FakeServer } from '@cophrase/client/testing';
import { MAIL_COMMANDS, WORKSPACE_HEADER, type Transport } from '@cophrase/contracts';
import { describe, expect, it, vi } from 'vitest';
import { connectServer } from '../api.ts';
import { startWorkspaces, workspaceSet } from '../workspace/set.ts';
import { mailStore } from './store.ts';

function twoWorkspaces() {
  const make = (seed: number, address: string) =>
    new FakeServer({
      mail: { threads: 16, seed, fixtures: false, mailboxes: [{ provider: 'gmail', address }] },
    });
  const home = make(11, 'sam@home.example');
  const acme = make(22, 'sam@acme.example');
  const servers = [home, acme];
  const transports = servers.map((server) => server.transport());
  const list = {
    workspaces: servers.map((server, index) => ({
      organization: {
        id: server.organizationId,
        name: index === 0 ? 'Sam' : 'Acme',
        slug: `w${index}`,
      },
      home: index === 0,
      role: 'owner',
      memberCount: 1,
      access: { state: 'ok', reason: '', until: null },
    })),
  };
  const transport: Transport = {
    request(request) {
      if (request.path.startsWith('/v1/workspaces'))
        return Promise.resolve({ status: 200, headers: {}, body: list });
      const named = request.headers?.[WORKSPACE_HEADER];
      return transports[named === acme.organizationId ? 1 : 0]!.request(request);
    },
    subscribe(onEvent) {
      const stops = transports.map((t, index) =>
        t.subscribe((event) =>
          onEvent({ ...event, organizationId: servers[index]!.organizationId }),
        ),
      );
      return () => stops.forEach((stop) => stop());
    },
    blobUrl: (path) => path,
  };
  connectServer(transport, 'test');
  return { home, acme };
}

const commandsOf = (server: FakeServer, type: string) =>
  server.requests.filter(
    (r) => r.path === '/v1/commands' && (r.body as { type?: string } | undefined)?.type === type,
  );

describe('mail across two workspaces', () => {
  it('merges lists, routes reads and commands, and searches both', async () => {
    const { home, acme } = twoWorkspaces();
    await startWorkspaces({ capability: true, userId: home.userId });
    expect(workspaceSet().entries()).toHaveLength(2);
    const store = mailStore();
    expect(store.workspaces).toBeDefined();

    const expected = mergeByDate([home.mail!.view('inbox'), acme.mail!.view('inbox')]);
    const list = store.threads.list({ view: 'inbox' });
    const lease = list.lease();
    lease.setRange(0, 50);
    await vi.waitFor(() => expect(list.rowAt(expected.length - 1)?.id).toBe(expected.at(-1)!.id), {
      timeout: 5000,
    });
    expect(list.getSnapshot().total).toBe(expected.length);
    expect(expected.map((_, i) => list.rowAt(i)?.id)).toEqual(expected.map((t) => t.id));

    // Mailboxes carry their workspace.
    const owners = new Set([...store.mailboxes.state.values()].map((m) => m.organizationId));
    expect(owners).toEqual(new Set([home.organizationId, acme.organizationId]));

    // A thread of the second workspace is read and archived there.
    const theirs = acme.mail!.view('inbox')[0]!;
    expect(store.workspaces!.ofThread(theirs.id)).toBe(acme.organizationId);
    const detail = await store.mail.threads.get(theirs.id);
    expect(detail.thread.id).toBe(theirs.id);
    store.triage.run({
      label: 'Archived',
      parts: [
        {
          threads: [list.rowAt(expected.findIndex((t) => t.id === theirs.id))!],
          command: (threadIds) => ({
            type: MAIL_COMMANDS.archive,
            payload: { threadIds, archived: true },
          }),
        },
      ],
    });
    await vi.waitFor(() => expect(commandsOf(acme, MAIL_COMMANDS.archive)).toHaveLength(1));
    expect(commandsOf(home, MAIL_COMMANDS.archive)).toHaveLength(0);

    // Search asks both workspaces.
    const word = acme.mail!.view('inbox')[1]!.subject.split(' ')[0]!;
    await store.mail.search({ q: word, limit: 50 });
    expect(home.requests.some((r) => r.path.startsWith('/v1/mail/search'))).toBe(true);
    expect(acme.requests.some((r) => r.path.startsWith('/v1/mail/search'))).toBe(true);
    lease.release();
  });
});
