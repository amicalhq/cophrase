// SPDX-License-Identifier: Apache-2.0

// Contracts for showing every workspace at once: the workspace a request acts in, the workspace
// list, events across workspaces, lists and search spanning workspaces, and home settings.
import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { CommandRequest } from './commands.ts';
import { ServerEvent } from './events.ts';
import { SearchQuery, ThreadListQuery, ThreadRankQuery, threadSortKey, View } from './mail.ts';
import { HOME_SETTING_KEYS, isHomeSettingKey } from './settings.ts';
import { WorkspaceResponse } from './workspace.ts';
import {
  WORKSPACE_ACCESS_OK,
  WORKSPACE_HEADER,
  WORKSPACE_RESOLUTION_ERRORS,
  WorkspaceHeaderValue,
  WorkspacesResponse,
} from './workspaces.ts';

const summary = (organizationId: string, home: boolean) => ({
  organization: { id: organizationId, name: 'W', slug: 'w' },
  home,
  access: WORKSPACE_ACCESS_OK,
  role: 'owner',
  memberCount: 1,
});

describe('workspace on requests', () => {
  it('names the workspace by organization id and maps errors to existing codes', () => {
    expect(WORKSPACE_HEADER).toBe(WORKSPACE_HEADER.toLowerCase());
    expect(WorkspaceHeaderValue.safeParse(newId('org')).success).toBe(true);
    expect(WorkspaceHeaderValue.safeParse(newId('usr')).success).toBe(false);
    expect(WORKSPACE_RESOLUTION_ERRORS).toEqual({
      workspace_required: 'bad_request',
      not_a_member: 'forbidden',
    });
  });

  it('records a command workspace and lists workspaces', () => {
    const org = newId('org');
    expect(
      CommandRequest.parse({ id: newId('cmd'), type: 'a.b', payload: {}, organizationId: org })
        .organizationId,
    ).toBe(org);
    expect(
      CommandRequest.safeParse({ id: newId('cmd'), type: 'a.b', organizationId: 'x' }).success,
    ).toBe(false);
    const list = WorkspacesResponse.parse({
      workspaces: [
        {
          organization: { id: org, name: 'Me', slug: 'me' },
          home: true,
          access: { state: 'ok', reason: '', until: null },
          role: 'owner',
          memberCount: 1,
        },
      ],
    });
    expect(list.workspaces[0]?.home).toBe(true);
  });
});

describe('workspace logo on read', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  const withLogo = (logo: unknown) => ({
    organization: { id: newId('org'), name: 'W', slug: 'w', logo },
    role: 'owner',
    memberCount: 1,
  });

  it('keeps an image data URL and reads anything else as none', () => {
    const list = (logo: unknown) =>
      WorkspacesResponse.parse({
        workspaces: [{ ...withLogo(logo), home: false, access: WORKSPACE_ACCESS_OK }],
      }).workspaces[0]!.organization.logo;
    const one = (logo: unknown) => WorkspaceResponse.parse(withLogo(logo)).organization.logo;
    for (const read of [list, one]) {
      expect(read(png)).toBe(png);
      expect(read(null)).toBeNull();
      expect(read('https://img.example.test/a.png')).toBeNull();
      expect(read('javascript:alert(1)')).toBeNull();
      expect(read('data:image/svg+xml;base64,PHN2Zz4=')).toBeNull();
      expect(read(42)).toBeNull();
    }
    expect(
      WorkspaceResponse.parse({
        ...withLogo(png),
        organization: { id: newId('org'), name: 'W', slug: 'w' },
      }).organization.logo,
    ).toBeUndefined();
  });
});

describe('workspace list', () => {
  it('reports home and access', () => {
    const home = newId('org');
    const other = newId('org');
    const list = WorkspacesResponse.parse({
      workspaces: [summary(home, true), summary(other, false)],
    });
    expect(list.workspaces.map((entry) => entry.home)).toEqual([true, false]);
    expect(list.workspaces[1]?.access).toEqual(WORKSPACE_ACCESS_OK);

    const suspended = WorkspacesResponse.parse({
      workspaces: [
        {
          ...summary(other, false),
          access: { state: 'suspended', reason: 'some_policy_reason', until: null },
        },
      ],
    });
    expect(suspended.workspaces[0]?.access.reason).toBe('some_policy_reason');
    const { access: _access, ...withoutAccess } = summary(other, false);
    expect(WorkspacesResponse.safeParse({ workspaces: [withoutAccess] }).success).toBe(false);
    expect(
      WorkspacesResponse.safeParse({
        workspaces: [
          { ...summary(other, false), access: { state: 'gone', reason: '', until: null } },
        ],
      }).success,
    ).toBe(false);
  });
});

describe('events across workspaces', () => {
  it('names the workspace of an event, optionally', () => {
    const org = newId('org');
    expect(ServerEvent.parse({ type: 'changes', seq: '3', organizationId: org })).toMatchObject({
      organizationId: org,
    });
    expect(ServerEvent.parse({ type: 'capabilities' }).organizationId).toBeUndefined();
    expect(ServerEvent.parse({ type: 'workspace_added', organizationId: org }).type).toBe(
      'workspace_added',
    );
    expect(ServerEvent.safeParse({ type: 'workspace_removed' }).success).toBe(false);
  });
});

describe('lists spanning workspaces', () => {
  it('takes an inline query and several mailboxes', () => {
    const [a, b] = [newId('mbx'), newId('mbx')];
    const query = { raw: 'label:Invoices', clauses: [{ kind: 'label', value: 'Invoices' }] };
    const list = ThreadListQuery.parse({
      mailboxIds: `${a},${b}`,
      query: JSON.stringify(query),
    });
    expect(list).toMatchObject({ view: 'all', mailboxIds: [a, b], limit: 50 });
    expect(list.query?.clauses[0]).toEqual({ kind: 'label', value: 'Invoices', negated: false });
    expect(ThreadListQuery.parse({ view: 'inbox', mailboxIds: [a] }).mailboxIds).toEqual([a]);
    expect(ThreadListQuery.safeParse({ query: '{not json' }).success).toBe(false);
    expect(ThreadListQuery.safeParse({ mailboxIds: 'mbx_nope' }).success).toBe(false);
    expect(SearchQuery.parse({ q: 'invoice', mailboxIds: a }).mailboxIds).toEqual([a]);
    // Existing requests parse as before.
    expect(ThreadListQuery.parse({ view: 'starred' }).view).toBe('starred');
  });

  it('ranks by the same sort key a list cursor carries', () => {
    const id = newId('thr');
    const sortAt = '2026-11-13T10:00:00.000Z';
    const key = threadSortKey({ id, sortAt });
    expect(JSON.parse(Buffer.from(key, 'base64url').toString('utf8'))).toEqual([
      Date.parse(sortAt),
      id,
    ]);
    expect(ThreadRankQuery.parse({ view: 'inbox', sortKey: key })).toMatchObject({ sortKey: key });
    expect(ThreadRankQuery.safeParse({ view: 'inbox' }).success).toBe(false);
  });

  it('accepts a view that covers every included mailbox', () => {
    const view = {
      id: newId('vw'),
      userId: newId('usr'),
      name: 'Invoices',
      icon: null,
      color: null,
      query: { raw: '', clauses: [] },
      mailboxIds: null,
      groupBy: 'none',
      presetKey: null,
      hidden: false,
      position: 0,
      revision: 0,
    };
    expect(View.parse(view).mailboxIds).toBeNull();
    const mailbox = newId('mbx');
    expect(View.parse({ ...view, mailboxIds: [mailbox] }).mailboxIds).toEqual([mailbox]);
  });
});

describe('home settings', () => {
  it('lists the keys kept in the home', () => {
    expect(HOME_SETTING_KEYS).toContain('layout');
    expect(isHomeSettingKey('appearance')).toBe(true);
    expect(isHomeSettingKey('compose')).toBe(false);
  });
});
