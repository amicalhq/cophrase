// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment jsdom
// Extension settings entries in the settings sidebar and on each workspace's page, and the
// workspace marks the settings screens show.
import type { WorkspaceSummary } from '@cophrase/contracts';
import { IconAt, IconChartBar, IconKey, IconPalette, IconPlug } from '@tabler/icons-react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installExtensions, uninstallExtensions } from '../../extension/install.ts';
import { useWorkspacePageHooks } from '../../extension/use.tsx';
import type { AppExtension, SettingsEntry } from '../../extension/types.ts';
import { perWorkspacePage } from '../../workspace/settings-links.ts';
import {
  groupSettingsItems,
  isAt,
  useExtensionSettingsItems,
  type PlacedSettingsItem,
  type SettingsItem,
} from './layout.tsx';
import { extensionWorkspaceLinks, isWorkspacePage, markProps } from './workspaces.tsx';

afterEach(() => uninstallExtensions());

/** What `hook` returns when called in a rendering component. */
function probe<T>(hook: () => T): T {
  let result: { value: T } | undefined;
  function Probe() {
    result = { value: hook() };
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return result!.value;
}

const Page = () => null;

const entry = (fields: Partial<SettingsEntry> & Pick<SettingsEntry, 'id'>): SettingsEntry => ({
  group: 'you',
  label: fields.id,
  icon: IconChartBar,
  component: Page,
  ...fields,
});

const sample = (settings: SettingsEntry[]): AppExtension => ({ id: 'sample', settings });

const item = (id: string, group: SettingsItem['group']): SettingsItem => ({
  id,
  group,
  label: id,
  icon: IconAt,
});

const added = (id: string, group: SettingsItem['group'], after?: string): PlacedSettingsItem => ({
  ...item(id, group),
  ...(after !== undefined ? { after } : {}),
});

// Built-in items in the order the list builds them, as the sidebar receives them.
const builtIn: SettingsItem[] = [
  item('accounts', 'you'),
  item('appearance', 'you'),
  { ...item('compose', 'preferences'), icon: IconPalette },
  item('signatures', 'workspace'),
  item('notifications', 'you'),
  { ...item('apps', 'integrations'), icon: IconPlug },
  { ...item('webhooks', 'integrations'), icon: IconKey },
  item('privacy', 'workspace'),
];

const ids = (groups: ReturnType<typeof groupSettingsItems>) =>
  groups.map((group) => [group.id, group.items.map((each) => each.id)]);

describe('the settings sidebar', () => {
  it('lists the built-in items as before when no extension adds any', () => {
    installExtensions([]);
    const extension = probe(() => useExtensionSettingsItems('/settings/accounts'));
    expect(extension).toEqual([]);
    const groups = groupSettingsItems(builtIn, extension);
    expect(ids(groups)).toEqual([
      ['you', ['accounts', 'appearance', 'notifications']],
      ['workspace', ['signatures', 'privacy']],
      ['preferences', ['compose']],
      ['integrations', ['apps', 'webhooks']],
    ]);
    // The same objects, in the group's order.
    expect(groups[0]!.items[0]).toBe(builtIn[0]);
  });

  it('places an entry after the one its `after` names, else last in its group', () => {
    const groups = groupSettingsItems(builtIn, [
      added('reports', 'you', 'accounts'),
      added('sample', 'workspace'),
      added('unknown-anchor', 'integrations', 'nothing-here'),
      added('other-group', 'preferences', 'accounts'),
    ]);
    expect(ids(groups)).toEqual([
      ['you', ['accounts', 'reports', 'appearance', 'notifications']],
      ['workspace', ['signatures', 'privacy', 'sample']],
      ['preferences', ['compose', 'other-group']],
      ['integrations', ['apps', 'webhooks', 'unknown-anchor']],
    ]);
  });

  it('keeps list order for entries after the same item, and waits for an added anchor', () => {
    const groups = groupSettingsItems(builtIn, [
      added('second', 'you', 'first'),
      added('first', 'you', 'accounts'),
      added('third', 'you', 'accounts'),
    ]);
    expect(groups[0]!.items.map((each) => each.id)).toEqual([
      'accounts',
      'first',
      'second',
      'third',
      'appearance',
      'notifications',
    ]);
    expect(groups[0]!.items.every((each) => !('after' in each))).toBe(true);
  });

  it('places entries whose anchors form a loop last', () => {
    const groups = groupSettingsItems(
      [],
      [added('one', 'ai', 'two'), added('two', 'ai', 'one'), added('free', 'ai')],
    );
    expect(groups.map((group) => group.items.map((each) => each.id))).toEqual([
      ['free', 'one', 'two'],
    ]);
  });

  it('shows an entry while its `useShown` is true, with its label, icon and description', () => {
    installExtensions([
      sample([
        entry({ id: 'reports', label: 'Reports', description: 'Numbers about your mail.' }),
        entry({ id: 'hidden', useShown: () => false }),
        entry({ id: 'shown', group: 'integrations', after: 'apps', useShown: () => true }),
      ]),
    ]);
    const items = probe(() => useExtensionSettingsItems('/settings/reports'));
    expect(items.map((each) => each.id)).toEqual(['reports', 'shown']);
    expect(items[0]).toMatchObject({
      label: 'Reports',
      icon: IconChartBar,
      group: 'you',
      description: 'Numbers about your mail.',
      active: true,
    });
    expect(items[1]).toMatchObject({ group: 'integrations', after: 'apps', active: false });
    expect(items[1]).not.toHaveProperty('description');
  });

  it('marks an entry active on its own pages only', () => {
    installExtensions([sample([entry({ id: 'reports' })])]);
    const at = (pathname: string) => probe(() => useExtensionSettingsItems(pathname))[0]!.active;
    expect(at('/settings/reports')).toBe(true);
    expect(at('/settings/reports/weekly')).toBe(true);
    expect(at('/settings/reports-old')).toBe(false);
    expect(at('/settings/accounts')).toBe(false);
  });

  it('tells a page apart from one whose name only starts the same', () => {
    installExtensions([sample([entry({ id: 'ai-usage' }), entry({ id: 'accounts-export' })])]);
    const items = probe(() => useExtensionSettingsItems('/settings/ai-usage'));
    expect(items.map((each) => [each.id, each.active])).toEqual([
      ['ai-usage', true],
      ['accounts-export', false],
    ]);
    // The rule the built-in items match by.
    expect(isAt('/settings/ai-usage', '/settings/ai')).toBe(false);
    expect(isAt('/settings/accounts-export', '/settings/accounts')).toBe(false);
    expect(isAt('/settings/ai', '/settings/ai')).toBe(true);
    expect(isAt('/settings/ai/models', '/settings/ai')).toBe(true);
  });
});

const workspace = (role: WorkspaceSummary['role']): WorkspaceSummary => ({
  organization: { id: 'org_acme', name: 'Acme', slug: 'acme', logo: null },
  home: false,
  access: { state: 'ok', reason: '', until: null },
  role,
  memberCount: 3,
});

describe('per-workspace pages', () => {
  it('has none from extensions when none is installed', () => {
    installExtensions([]);
    expect(extensionWorkspaceLinks(workspace('owner'))).toEqual([]);
    expect(isWorkspacePage('reports')).toBe(false);
    expect(perWorkspacePage('reports')).toBeUndefined();
    expect(perWorkspacePage('labels')).toBe('labels');
    expect(perWorkspacePage('workspace')).toBeUndefined();
  });

  it('resolves an entry with `perWorkspace` by its page name and maps its id to it', () => {
    installExtensions([
      sample([
        entry({
          id: 'reports',
          label: 'Reports',
          group: 'workspace',
          perWorkspace: { page: 'workspace-reports', title: 'Workspace reports' },
        }),
        entry({ id: 'sample', group: 'workspace', perWorkspace: {} }),
        entry({ id: 'personal', group: 'you' }),
      ]),
    ]);
    expect(isWorkspacePage('workspace-reports')).toBe(true);
    expect(isWorkspacePage('reports')).toBe(false);
    expect(isWorkspacePage('sample')).toBe(true);
    expect(isWorkspacePage('personal')).toBe(false);
    expect(isWorkspacePage('compose')).toBe(true);
    expect(isWorkspacePage('toString')).toBe(false);
    expect(perWorkspacePage('reports')).toBe('workspace-reports');
    expect(perWorkspacePage('sample')).toBe('sample');
    expect(perWorkspacePage('personal')).toBeUndefined();
    expect(extensionWorkspaceLinks(workspace('member'))).toEqual([
      { id: 'reports', label: 'Workspace reports', page: 'workspace-reports' },
      { id: 'sample', label: 'sample', page: 'sample' },
    ]);
  });

  it('lists a page on the overview only while its `shown` is true or omitted', () => {
    installExtensions([
      sample([
        entry({
          id: 'reports',
          group: 'workspace',
          perWorkspace: { shown: (each) => each.role === 'owner' || each.role === 'admin' },
        }),
        entry({ id: 'exports', group: 'workspace', perWorkspace: {} }),
      ]),
    ]);
    expect(extensionWorkspaceLinks(workspace('owner')).map((link) => link.id)).toEqual([
      'reports',
      'exports',
    ]);
    expect(extensionWorkspaceLinks(workspace('member')).map((link) => link.id)).toEqual([
      'exports',
    ]);
  });

  it('leaves out a page whose `shown` throws, and logs it once', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    installExtensions([
      sample([
        entry({
          id: 'reports',
          group: 'workspace',
          perWorkspace: {
            shown: () => {
              throw new Error('shown');
            },
          },
        }),
        entry({ id: 'exports', group: 'workspace', perWorkspace: {} }),
      ]),
    ]);
    expect(extensionWorkspaceLinks(workspace('owner')).map((link) => link.id)).toEqual(['exports']);
    extensionWorkspaceLinks(workspace('owner'));
    expect(log.mock.calls.map((call): unknown => call[0])).toEqual([
      'Extension "sample" failed in settings.reports.perWorkspace.shown; it is left out there.',
    ]);
    log.mockRestore();
  });

  it("shows a page's value on the overview, and none when its `value` throws", () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    installExtensions([
      sample([
        entry({
          id: 'reports',
          group: 'workspace',
          perWorkspace: { value: (each) => String(each.organization.name.length) },
        }),
        entry({
          id: 'exports',
          group: 'workspace',
          perWorkspace: {
            value: () => {
              throw new Error('value');
            },
          },
        }),
      ]),
    ]);
    expect(extensionWorkspaceLinks(workspace('owner'))).toEqual([
      { id: 'reports', label: 'reports', page: 'reports', value: '4' },
      { id: 'exports', label: 'exports', page: 'exports' },
    ]);
    expect(log.mock.calls.map((call): unknown => call[0])).toEqual([
      'Extension "sample" failed in settings.exports.perWorkspace.value; it is left out there.',
    ]);
    log.mockRestore();
  });
});

describe('per-workspace hooks', () => {
  it('lists a page by its `useShown` and shows its `useValue`, read for each workspace', () => {
    installExtensions([
      sample([
        entry({
          id: 'reports',
          group: 'workspace',
          perWorkspace: {
            useShown: (each) => each.role !== 'member',
            useValue: (each) => `${each.memberCount} people`,
            value: () => 'plain',
          },
        }),
        entry({
          id: 'exports',
          group: 'workspace',
          perWorkspace: { shown: () => true, useShown: () => false },
        }),
        entry({ id: 'audits', group: 'workspace', perWorkspace: { value: () => 'plain' } }),
      ]),
    ]);
    const owner = workspace('owner');
    const member = workspace('member');
    expect(
      extensionWorkspaceLinks(
        owner,
        probe(() => useWorkspacePageHooks(owner)),
      ),
    ).toEqual([
      { id: 'reports', label: 'reports', page: 'reports', value: `${owner.memberCount} people` },
      { id: 'audits', label: 'audits', page: 'audits', value: 'plain' },
    ]);
    expect(
      extensionWorkspaceLinks(
        member,
        probe(() => useWorkspacePageHooks(member)),
      ).map((link) => link.id),
    ).toEqual(['audits']);
    // Without the hooks' answers (outside a render), the plain fields decide.
    expect(extensionWorkspaceLinks(member).map((link) => link.id)).toEqual([
      'reports',
      'exports',
      'audits',
    ]);
  });

  it('keeps the plain value when `useValue` returns none', () => {
    installExtensions([
      sample([
        entry({
          id: 'reports',
          group: 'workspace',
          perWorkspace: { useValue: () => undefined, value: () => 'plain' },
        }),
      ]),
    ]);
    const owner = workspace('owner');
    expect(
      extensionWorkspaceLinks(
        owner,
        probe(() => useWorkspacePageHooks(owner)),
      ),
    ).toEqual([{ id: 'reports', label: 'reports', page: 'reports', value: 'plain' }]);
  });
});

describe('workspace marks', () => {
  it('passes a badge and a lock to the workspace summary, and nothing without a mark', () => {
    expect(markProps(undefined)).toEqual({});
    expect(markProps({ note: 'Only a note' })).toEqual({});
    const badge = <span>New</span>;
    expect(markProps({ badge, locked: { reason: 'Unavailable for now.' } })).toEqual({
      badge,
      locked: true,
    });
  });
});
