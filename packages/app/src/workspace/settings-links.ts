// SPDX-License-Identifier: AGPL-3.0-only

// Where a settings page lives. Accounts is one page for every workspace (`accountsLink`). With
// several workspaces, pages about a workspace's mail (calendars, AI, labels, ...) are reached
// through that workspace:
// `/settings/workspaces/<id>/<page>`. A link names the workspace it is about; inside a workspace's
// settings it is that one, elsewhere the home. Pages about you, and every page with one workspace,
// keep their `/settings/<page>` path. A settings entry of an extension with `perWorkspace` maps
// the same way, to its `perWorkspace.page` (its id when omitted).
import { extensionSettings } from '../extension/use.tsx';
import { useSettingsWorkspace } from './scope.tsx';
import { isMultiWorkspace, useWorkspaceMode, workspaceSet } from './set.ts';

/** One-workspace pages and the per-workspace page each becomes. */
const PER_WORKSPACE: Record<string, string> = {
  compose: 'compose',
  signatures: 'signatures',
  templates: 'templates',
  identities: 'identities',
  ai: 'ai',
  labels: 'labels',
  automations: 'automations',
  'daily-brief': 'daily-brief',
  webhooks: 'webhooks',
  calendar: 'calendar',
  calendars: 'calendars',
  privacy: 'privacy',
};

/** The per-workspace page that one-workspace page `page` becomes, or undefined when none. */
export function perWorkspacePage(page: string): string | undefined {
  const builtIn = PER_WORKSPACE[page];
  if (builtIn) return builtIn;
  const entry = extensionSettings().find((candidate) => candidate.id === page);
  return entry?.perWorkspace ? (entry.perWorkspace.page ?? entry.id) : undefined;
}

export type SettingsTarget =
  | { to: '/settings/workspaces/$workspaceId/$page'; params: { workspaceId: string; page: string } }
  | { to: string; params?: undefined };

/** What Accounts opens scrolled to: an account's row (highlighted), else a workspace's section. */
export interface AccountsFocus {
  mailboxId?: string | null | undefined;
  workspaceId?: string | null | undefined;
}

/** Settings → Accounts, scrolled to an account or a workspace's accounts. */
export function accountsLink(focus: AccountsFocus = {}): {
  to: '/settings/accounts';
  search: { focus?: string; workspace?: string };
} {
  return {
    to: '/settings/accounts',
    search: {
      ...(focus.mailboxId ? { focus: focus.mailboxId } : {}),
      ...(focus.workspaceId && !focus.mailboxId ? { workspace: focus.workspaceId } : {}),
    },
  };
}

/** The route of settings page `page` (a one-workspace name such as `calendars`). */
export function settingsTarget(page: string, workspaceId?: string): SettingsTarget {
  const scoped = perWorkspacePage(page);
  const id = workspaceId ?? workspaceSet().home()?.organizationId;
  if (isMultiWorkspace() && scoped && id)
    return {
      to: '/settings/workspaces/$workspaceId/$page',
      params: { workspaceId: id, page: scoped },
    };
  return { to: `/settings/${page}` };
}

/**
 * The route of settings page `page` for the screen rendering: in the workspace it names, else
 * the workspace of the settings page it is on, else the home.
 */
export function useSettingsTarget(page: string, workspaceId?: string): SettingsTarget {
  useWorkspaceMode();
  const scope = useSettingsWorkspace();
  return settingsTarget(page, workspaceId ?? scope);
}

/** `target` as `Link` or `navigate` props (typed as the settings route; its params ride along). */
export function asLink(target: SettingsTarget): { to: '/settings' } {
  return target as unknown as { to: '/settings' };
}

/** The Settings entry point: always Accounts. */
export function useSettingsHome(): { to: '/settings' } {
  return asLink({ to: '/settings/accounts' });
}
