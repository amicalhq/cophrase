// SPDX-License-Identifier: AGPL-3.0-only

import { IconInbox, IconPalette, IconStar } from '@tabler/icons-react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AiUnavailableState } from '../ai/dock.tsx';
import { DropdownMenuItem } from '../ui/dropdown-menu.tsx';
import { AppShell, NavItems } from './app-shell.tsx';
import { SidebarProvider } from '../ui/sidebar.tsx';
import {
  outboxFailedTrayEntry,
  OutboxFailedNotice,
  workspaceLostMessage,
} from './workspace-misc.tsx';
import {
  labelNavSection,
  workspaceAccessibleName,
  WorkspaceIcon,
  workspaceInitial,
  workspaceNavSections,
  workspaceSectionId,
  WorkspaceSettingsPage,
  WorkspaceSettingsSidebar,
  type WorkspaceNavEntry,
} from './workspaces.tsx';

const home: WorkspaceNavEntry = {
  id: 'ws-home',
  name: 'Sam Park',
  mailboxes: [
    {
      id: 'mb-1',
      name: 'Personal',
      address: 'sam@example.test',
      color: '#3478e5',
      unread: 4,
      labels: [],
    },
  ],
};
const acme: WorkspaceNavEntry = {
  id: 'ws-acme',
  name: 'Acme',
  mailboxes: [
    {
      id: 'mb-2',
      name: 'Work',
      address: 'sam@acme.test',
      color: '#14907f',
      unread: 12,
      labels: [],
    },
    {
      id: 'mb-3',
      name: 'Support',
      address: 'help@acme.test',
      color: null,
      mark: { label: 'Workspace mailbox' },
      labels: [],
    },
  ],
};
const unavailable: WorkspaceNavEntry = {
  id: 'ws-old',
  name: 'Old Co',
  locked: true,
  mailboxes: [],
};

function shell(sections: ReturnType<typeof workspaceNavSections>, collapsed = new Set<string>()) {
  return renderToStaticMarkup(
    <AppShell
      account={{ name: 'Sam Park' }}
      sidebarCollapsible="none"
      collapsedSections={collapsed}
      onSectionOpenChange={() => {}}
      sections={[
        { id: 'views', items: [{ id: 'all', label: 'All inboxes', icon: IconInbox }] },
        ...sections,
        labelNavSection({ labels: [{ id: 'l-1', name: 'Receipts', unread: 3 }] }),
      ]}
    >
      <div />
    </AppShell>,
  );
}

const nav = (workspaces: WorkspaceNavEntry[]) =>
  workspaceNavSections({ workspaces, expanded: new Set(), onExpandedChange: () => {} });

describe('workspace sidebar', () => {
  it('gives each workspace a section with its icon, name, lock and mailboxes', () => {
    const html = shell(nav([home, acme, unavailable]));
    expect(html.match(/data-testid="workspace-heading"/g)).toHaveLength(3);
    expect(html.match(/data-testid="workspace-locked"/g)).toHaveLength(1);
    expect(html.match(/data-testid="mailbox-mark"/g)).toHaveLength(1);
    expect(html).toContain('Receipts');
  });

  it('names a heading with its lock', () => {
    const html = shell(nav([home, acme, unavailable]));
    expect(html).toContain('aria-label="Acme"');
    expect(html).toContain('aria-label="Old Co, Unavailable"');
    expect(workspaceAccessibleName({ name: 'X' })).toBe('X');
  });

  it('hides the heading and its chevron with one workspace', () => {
    const html = shell([nav([home])[0]!]).replace(/data-section="labels"[\s\S]*$/, '');
    expect(html).not.toContain('data-testid="workspace-heading"');
    expect(html).not.toContain('tabler-icon-chevron-right');
    expect(html).toContain('Personal');
  });

  it('keys collapsed state by workspace section id', () => {
    expect(nav([home, acme]).map((s) => s.id)).toEqual([
      workspaceSectionId('ws-home'),
      'workspace:ws-acme',
    ]);
  });
});

describe('AppShell header', () => {
  it('shows the account with a menu, or without one', () => {
    const withMenu = renderToStaticMarkup(
      <AppShell
        account={{ name: 'Sam Park' }}
        menu={<DropdownMenuItem>Settings</DropdownMenuItem>}
        sidebarCollapsible="none"
      >
        <div />
      </AppShell>,
    );
    expect(withMenu).toContain('aria-label="Account: Sam Park"');
    const plain = renderToStaticMarkup(
      <AppShell account={{ name: 'Sam Park' }} sidebarCollapsible="none">
        <div />
      </AppShell>,
    );
    expect(plain).toContain('data-testid="account-menu"');
    expect(plain).not.toContain('aria-label="Account: Sam Park"');
  });

  it('draws a nav item’s leading mark in place of its icon, and trailing marks', () => {
    const html = renderToStaticMarkup(
      <SidebarProvider>
        <NavItems
          items={[
            {
              id: 'a',
              label: 'Acme',
              icon: IconStar,
              leading: <span data-testid="lead" />,
              trailing: <span data-testid="trail" />,
            },
          ]}
        />
      </SidebarProvider>,
    );
    expect(html).toContain('data-testid="lead"');
    expect(html).toContain('data-testid="trail"');
    expect(html).not.toContain('tabler-icon-star');
  });
});

describe('WorkspaceIcon', () => {
  it('draws the initial on a tone without an image, and the image when there is one', () => {
    expect(workspaceInitial('  acme inc')).toBe('A');
    const initial = renderToStaticMarkup(<WorkspaceIcon workspace={acme} />);
    expect(initial).toContain('>A<');
    expect(initial).toMatch(/bg-avatar-\d+/);
    const image = renderToStaticMarkup(
      <WorkspaceIcon workspace={{ ...acme, image: 'data:image/png;base64,iVBORw0KGgo=' }} />,
    );
    expect(image).toContain('<img');
    expect(image).not.toMatch(/bg-avatar-\d+/);
  });

  it('draws only inline images: a remote URL or another scheme shows the initial', () => {
    for (const bad of [
      'https://img.example.test/a.png',
      'javascript:alert(1)',
      'data:image/svg+xml;base64,PHN2Zz4=',
      'data:text/html;base64,PGI+',
    ]) {
      const markup = renderToStaticMarkup(<WorkspaceIcon workspace={{ ...acme, image: bad }} />);
      expect(markup).not.toContain('<img');
      expect(markup).toContain('>A<');
    }
  });
});

describe('workspace settings', () => {
  it('lists You pages, every workspace and Integrations', () => {
    const html = renderToStaticMarkup(
      <AppShell
        account={{ name: 'Sam' }}
        sidebarCollapsible="none"
        sidebar={
          <WorkspaceSettingsSidebar
            back={<a href="/" />}
            you={[{ id: 'appearance', label: 'Appearance', icon: IconPalette }]}
            workspaces={[{ ...acme, active: true }, unavailable]}
            integrations={[{ id: 'apps', label: 'Apps', icon: IconPalette }]}
          />
        }
      >
        <div />
      </AppShell>,
    );
    expect(html).toContain('>Workspaces<');
    expect(html).toContain('Integrations');
    expect(html).toContain('data-testid="workspace-locked"');
  });

  it('shows grouped rows and hides rows without links', () => {
    const html = renderToStaticMarkup(
      <WorkspaceSettingsPage
        workspace={acme}
        accountCount={3}
        links={{
          accounts: <a href="/mb" className="from-link" />,
          screener: <a href="/s" />,
        }}
      />,
    );
    expect(html).toContain('>3<');
    expect(html).toContain('Mail settings for this workspace');
    expect(html).toContain('Accounts');
    expect(html).not.toContain('Signatures and templates');
    expect(html).toContain('from-link');
  });
});

describe('neutral workspace marks', () => {
  const marked: WorkspaceNavEntry = {
    id: 'ws-marked',
    name: 'Marked',
    badge: <span data-testid="sample-badge">New</span>,
    locked: true,
    mailboxes: [],
  };

  it('shows a badge and a lock in the sidebar heading, named as unavailable', () => {
    const html = shell(nav([home, marked]));
    expect(html).toContain('data-testid="sample-badge"');
    expect(html).toContain('data-testid="workspace-locked"');
    expect(html).toContain('aria-label="Marked, Unavailable"');
    expect(workspaceAccessibleName({ name: 'X', locked: true })).toBe('X, Unavailable');
  });

  it('shows the badge in the settings list, and what follows the workspaces', () => {
    const html = renderToStaticMarkup(
      <AppShell
        account={{ name: 'Sam' }}
        sidebarCollapsible="none"
        sidebar={
          <WorkspaceSettingsSidebar
            back={<a href="/" />}
            you={[]}
            workspaces={[marked]}
            afterWorkspaces={<span data-testid="after-workspaces" />}
          />
        }
      >
        <div />
      </AppShell>,
    );
    expect(html).toContain('data-testid="sample-badge"');
    expect(html).toContain('data-testid="workspace-locked"');
    // Inside the Workspaces group, after its items.
    const group = html.slice(html.indexOf('>Workspaces<'));
    expect(group.indexOf('Marked')).toBeLessThan(group.indexOf('data-testid="after-workspaces"'));
    expect(html.indexOf('data-testid="after-workspaces"')).toBeLessThan(html.indexOf('</nav>'));
  });

  it('renders the settings sidebar as before when there is nothing after the workspaces', () => {
    const sidebar = (extra: object) =>
      renderToStaticMarkup(
        <SidebarProvider>
          <WorkspaceSettingsSidebar back={<a href="/" />} you={[]} workspaces={[acme]} {...extra} />
        </SidebarProvider>,
      );
    const Empty = () => null;
    expect(sidebar({ afterWorkspaces: <Empty /> })).toBe(sidebar({}));
  });

  it('lists the workspace’s own pages, with the note and what ends the page', () => {
    const html = renderToStaticMarkup(
      <WorkspaceSettingsPage
        workspace={marked}
        links={{ accounts: <a href="/a" /> }}
        extraLinks={[
          { id: 'general', label: 'General', render: <a href="/general" /> },
          {
            id: 'reports',
            label: 'Reports',
            description: 'Weekly numbers',
            value: '12',
            render: <a href="/reports" />,
          },
        ]}
        note="A line about this workspace."
      >
        <span data-testid="page-end" />
      </WorkspaceSettingsPage>,
    );
    expect(html.indexOf('>General<')).toBeLessThan(html.indexOf('Reports'));
    expect(html).toContain('href="/reports"');
    expect(html.indexOf('Reports')).toBeLessThan(html.indexOf('Weekly numbers'));
    expect(html.indexOf('Weekly numbers')).toBeLessThan(html.indexOf('>12<'));
    expect(html).toContain('A line about this workspace.');
    expect(html.indexOf('data-testid="workspace-settings-mail"')).toBeLessThan(
      html.indexOf('data-testid="page-end"'),
    );
  });

  it('places an extra page after the row it names, or last when that row is not shown', () => {
    const html = renderToStaticMarkup(
      <WorkspaceSettingsPage
        workspace={acme}
        links={{}}
        extraLinks={[
          { id: 'general', label: 'General', render: <a href="/general" /> },
          // Names a link listed after it: placed once that one is.
          { id: 'audits', label: 'Audits', render: <a href="/audits" />, after: 'reports' },
          { id: 'exports', label: 'Exports', render: <a href="/exports" /> },
          { id: 'reports', label: 'Reports', render: <a href="/reports" />, after: 'general' },
          { id: 'rules', label: 'Rules', render: <a href="/rules" />, after: 'members' },
        ]}
      />,
    );
    const order = ['General', 'Reports', 'Audits', 'Exports', 'Rules'].map((label) =>
      html.indexOf(`>${label}<`),
    );
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('shows why a locked workspace cannot be used in place of its pages', () => {
    const html = renderToStaticMarkup(
      <WorkspaceSettingsPage
        workspace={marked}
        links={{ accounts: <a href="/a" /> }}
        extraLinks={[{ id: 'reports', label: 'Reports', render: <a href="/reports" /> }]}
        lockedReason="This workspace is unavailable right now."
      >
        <span data-testid="page-end" />
      </WorkspaceSettingsPage>,
    );
    expect(html).toContain('data-testid="workspace-settings-locked"');
    expect(html).toContain('This workspace is unavailable right now.');
    expect(html).not.toContain('data-testid="workspace-settings-workspace"');
    expect(html).not.toContain('data-testid="workspace-settings-mail"');
    expect(html).toContain('data-testid="page-end"');
  });

  it('shows locked content with its actions in place of the pages and the reason', () => {
    const html = renderToStaticMarkup(
      <WorkspaceSettingsPage
        workspace={marked}
        links={{ accounts: <a href="/a" /> }}
        lockedReason="This workspace is unavailable right now."
        lockedContent={
          <div data-testid="sample-locked">
            <button type="button">Ask for access</button>
          </div>
        }
      />,
    );
    expect(html).toContain('data-testid="sample-locked"');
    expect(html).toContain('>Ask for access<');
    expect(html).not.toContain('This workspace is unavailable right now.');
    expect(html).not.toContain('data-testid="workspace-settings-mail"');
  });

  it('renders as before without the new props', () => {
    const props = { workspace: acme, links: { accounts: <a href="/a" /> } };
    expect(renderToStaticMarkup(<WorkspaceSettingsPage {...props} />)).toBe(
      renderToStaticMarkup(<WorkspaceSettingsPage {...props} extraLinks={[]} />),
    );
    expect(renderToStaticMarkup(<WorkspaceSettingsPage {...props} />)).not.toContain(
      'workspace-badge',
    );
  });
});

describe('outbox, toast and AI', () => {
  it('keeps a failed message in the tray with a Discard close', () => {
    const entry = outboxFailedTrayEntry({
      id: 'o1',
      subject: 'Plan',
      onOpen: () => {},
      onDiscard: () => {},
    });
    expect(entry.alert).toBe("Couldn't be sent");
    expect(entry.closeLabel).toBe('Discard Plan');
    expect(entry.keyboardClose).toBe(false);
    const html = renderToStaticMarkup(
      <OutboxFailedNotice
        subject="Plan"
        reason="You no longer have access to Acme."
        onDiscard={() => {}}
      />,
    );
    expect(html).toContain('couldn&#x27;t be sent');
    expect(html).toContain('data-testid="outbox-discard"');
  });

  it('names the workspace in the lost-workspace toast', () => {
    expect(workspaceLostMessage('Acme').title).toBe('You no longer have access to Acme');
  });

  it('words AI unavailable by the actions given', () => {
    const keyOnly = renderToStaticMarkup(<AiUnavailableState onAddKey={() => {}} />);
    expect(keyOnly).toContain('AI isn&#x27;t available');
    expect(keyOnly).toContain('Add your own key');
    expect(keyOnly).toContain('Add a key');
    const none = renderToStaticMarkup(<AiUnavailableState />);
    expect(none).toContain('no key of your own');
    expect(none).not.toContain('Add a key');
    const custom = renderToStaticMarkup(<AiUnavailableState description="Ask your admin." />);
    expect(custom).toContain('Ask your admin.');
  });
});
