// SPDX-License-Identifier: AGPL-3.0-only

// The one place token callers are checked: families refused whatever a declaration says,
// `person` and undeclared refused, scopes not implying each other, other callers unchecked.
import type { ApiScope } from '@cophrase/contracts';
import { describe, expect, it } from 'vitest';
import {
  assertTokenCommand,
  assertTokenRoute,
  isTokenRefusedCommand,
  isTokenRefusedRoute,
  tokenAllows,
} from '../src/api-scopes.ts';
import type { RequestContext } from '../src/module.ts';

const token = (scopes: readonly ApiScope[]) =>
  ({
    authMethod: 'token',
    token: { id: 'key_01jx0000000000000000000000', scopes },
  }) as Pick<RequestContext, 'authMethod' | 'token'>;

describe('token scope checks', () => {
  it('matches families by whole path segments and command prefixes', () => {
    expect(isTokenRefusedRoute('/v1/workspace')).toBe(true);
    expect(isTokenRefusedRoute('/v1/workspace/settings')).toBe(true);
    expect(isTokenRefusedRoute('/v1/workspaces-like')).toBe(false);
    expect(isTokenRefusedRoute('/v1/mail/threads')).toBe(false);
    expect(isTokenRefusedCommand('workspace.settings.update')).toBe(true);
    expect(isTokenRefusedCommand('settings.organization.update')).toBe(true);
    expect(isTokenRefusedCommand('ai.organization_provider.create')).toBe(true);
    expect(isTokenRefusedCommand('settings.update')).toBe(false);
    expect(isTokenRefusedCommand('mail.thread.archive')).toBe(false);
    // Reading secrets for an archive: listed by type, nothing else matches.
    expect(isTokenRefusedCommand('mail.mailbox.transfer_password')).toBe(true);
    expect(isTokenRefusedCommand('ai.provider.transfer_key')).toBe(true);
    expect(isTokenRefusedCommand('mail.mailbox.transfer_password_x')).toBe(false);
  });

  it('passes a token only with the declared scope', () => {
    expect(() => assertTokenRoute(token(['read']), '/v1/mail/search', 'read')).not.toThrow();
    expect(() => assertTokenRoute(token(['send']), '/v1/mail/search', 'read')).toThrow(
      /read scope/,
    );
    expect(() => assertTokenCommand(token(['send']), 'mail.draft.send', 'send')).not.toThrow();
    // Scopes don't imply each other.
    expect(() => assertTokenCommand(token(['send']), 'mail.draft.create', 'compose')).toThrow();
    expect(tokenAllows(token(['read', 'triage']), 'triage')).toBe(true);
  });

  it('refuses undeclared, person-only and refused-family routes and commands', () => {
    const all = token(['read', 'triage', 'compose', 'send', 'settings', 'mcp']);
    expect(() => assertTokenRoute(all, '/v1/x', undefined)).toThrow(/Not available/);
    expect(() => assertTokenCommand(all, 'x.y', undefined)).toThrow(/Not available/);
    expect(() => assertTokenRoute(all, '/v1/x', 'person')).toThrow(/can’t be used here/);
    // A family wins over a declaration that says otherwise.
    expect(() => assertTokenRoute(all, '/v1/workspace', 'read')).toThrow(/can’t be used here/);
    expect(() => assertTokenRoute(all, '/v1/workspace/members', 'command')).toThrow();
    expect(() => assertTokenCommand(all, 'workspace.settings.update', 'settings')).toThrow();
    // `any`: every valid token, but never in a refused family.
    expect(() => assertTokenRoute(token(['mcp']), '/v1/session', 'any')).not.toThrow();
    expect(() => assertTokenRoute(all, '/v1/workspace/x', 'any')).toThrow();
    // `/v1/commands` leaves the decision to each command.
    expect(() => assertTokenRoute(all, '/v1/commands', 'command')).not.toThrow();
  });

  it('leaves people unchecked (their role checks apply)', () => {
    for (const authMethod of ['local', 'session', 'bearer'] as const) {
      expect(() => assertTokenRoute({ authMethod }, '/v1/workspace', undefined)).not.toThrow();
      expect(() =>
        assertTokenCommand({ authMethod }, 'workspace.settings.update', undefined),
      ).not.toThrow();
    }
  });
});
