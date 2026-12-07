// SPDX-License-Identifier: Apache-2.0

// Lists a module may extend: a value of the right form that no built-in list names parses (and
// its reader treats it as unknown); a malformed one is refused.
import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import {
  AiPauseReason,
  AiProvider,
  AiProviderType,
  AiState,
  BUILT_IN_AI_PAUSE_REASONS,
  BuiltInNotificationData,
  BuiltInServerEvent,
  EXTENSION_EVENT_TYPE_FORMAT,
  EXTENSION_NOTIFICATION_KIND_FORMAT,
  AuditAction,
  AuditEvent,
  Change,
  NotificationData,
  NotificationKind,
  PROVIDER_TYPES,
  SCOPE_TYPES,
  Scope,
  ServerEvent,
} from './index.ts';

describe('scope types', () => {
  it('takes the built-in types and any lowercase snake_case type', () => {
    for (const type of Object.values(SCOPE_TYPES)) {
      expect(Scope.safeParse({ type, id: 'x' }).success).toBe(true);
    }
    expect(Scope.parse({ type: 'project_board', id: 'b1' })).toEqual({
      type: 'project_board',
      id: 'b1',
    });
  });

  it('refuses a malformed type', () => {
    for (const type of ['', 'Board', 'board-1', '1board', 'a'.repeat(41)]) {
      expect(Scope.safeParse({ type, id: 'x' }).success, type).toBe(false);
    }
    expect(
      Change.safeParse({
        seq: '1',
        scopeType: 'Not a scope',
        scopeId: 'x',
        entity: 'card',
        entityId: 'c1',
        op: 'upsert',
        revision: 1,
        actor: 'system:test',
      }).success,
    ).toBe(false);
  });
});

describe('audit actions', () => {
  it('takes any dotted action', () => {
    for (const action of ['board.archived', 'board.card.moved', 'mail_v2.rule_run']) {
      expect(AuditAction.safeParse(action).success, action).toBe(true);
    }
    const event = AuditEvent.parse({
      organizationId: newId('org'),
      action: 'board.archived',
      actor: 'system',
      targetType: 'board',
      targetId: 'b1',
    });
    expect(event).toMatchObject({ action: 'board.archived', changes: {}, clientAddress: null });
  });

  it('refuses a malformed action', () => {
    for (const action of ['board', 'Board.archived', 'board.', '.archived', 'board archived']) {
      expect(AuditAction.safeParse(action).success, action).toBe(false);
    }
  });
});

/** The literal values a discriminated union's members take for `key`. */
function discriminators(union: { options: readonly unknown[] }, key: string): string[] {
  return union.options.flatMap((option) => {
    const field = (
      option as { shape: Record<string, { values?: Set<string>; options?: string[] }> }
    ).shape[key]!;
    return field.values ? [...field.values] : [...(field.options ?? [])];
  });
}

describe('built-in names and extension names', () => {
  it('never overlap: no built-in kind or event type has the dotted extension form', () => {
    const kinds = discriminators(BuiltInNotificationData, 'kind');
    const types = discriminators(BuiltInServerEvent, 'type');
    expect(kinds.length).toBeGreaterThan(5);
    expect(types.length).toBeGreaterThan(5);
    for (const kind of kinds)
      expect(EXTENSION_NOTIFICATION_KIND_FORMAT.test(kind), kind).toBe(false);
    for (const type of types) expect(EXTENSION_EVENT_TYPE_FORMAT.test(type), type).toBe(false);
  });
});

describe('server events', () => {
  it('takes a dotted event a module adds, keeping its fields', () => {
    const event = { type: 'boards.moved', boardId: 'b1', organizationId: newId('org') };
    expect(ServerEvent.parse(event)).toEqual(event);
  });

  it('refuses an undotted unknown event, a malformed name and a malformed built-in one', () => {
    expect(ServerEvent.safeParse({ type: 'boards_moved' }).success).toBe(false);
    expect(ServerEvent.safeParse({ type: 'Boards.Moved' }).success).toBe(false);
    expect(ServerEvent.safeParse({ type: 'changes' }).success).toBe(false);
    expect(ServerEvent.safeParse({ type: 'boards.moved', organizationId: 'x' }).success).toBe(
      false,
    );
  });
});

describe('notification kinds', () => {
  it('takes a dotted kind a module adds, keeping its data', () => {
    const data = { kind: 'boards.moved', boardId: 'b1', threadId: null };
    expect(NotificationData.parse(data)).toEqual(data);
    expect(NotificationKind.safeParse('boards.moved').success).toBe(true);
    expect(NotificationKind.safeParse('new_mail').success).toBe(true);
  });

  it('refuses an undotted unknown kind and a built-in kind with bad data', () => {
    expect(NotificationData.safeParse({ kind: 'boards_moved' }).success).toBe(false);
    expect(NotificationData.safeParse({ kind: 'new_mail', threadId: 'x' }).success).toBe(false);
    expect(NotificationKind.safeParse('boards_moved').success).toBe(false);
  });
});

describe('AI provider types', () => {
  const row = {
    id: newId('aip'),
    ownerType: 'source',
    ownerId: newId('org'),
    providerType: 'sample',
    displayName: 'Sample AI',
    baseUrl: null,
    hasKey: false,
    status: 'ok',
    lastErrorCode: null,
    picksOwnModel: true,
    revision: 0,
  };

  it('takes the catalog keys and a provider source id', () => {
    for (const type of PROVIDER_TYPES)
      expect(AiProviderType.safeParse(type).success, type).toBe(true);
    expect(AiProvider.parse(row)).toMatchObject({
      ownerType: 'source',
      providerType: 'sample',
      displayName: 'Sample AI',
      picksOwnModel: true,
    });
  });

  it('refuses a malformed type and an unknown owner type', () => {
    for (const type of ['', 'Sample', 'sample-ai', '1sample', 'a'.repeat(41)]) {
      expect(AiProviderType.safeParse(type).success, type).toBe(false);
    }
    expect(AiProvider.safeParse({ ...row, ownerType: 'server' }).success).toBe(false);
    expect(AiProvider.safeParse({ ...row, picksOwnModel: undefined }).success).toBe(false);
  });
});

describe('AI pause reasons', () => {
  const state = {
    userId: newId('usr'),
    pausedUntil: null,
    pausedSince: new Date(0).toISOString(),
    pendingSincePause: 0,
    revision: 1,
  };

  it('takes the built-in reasons and a reason a provider source gives', () => {
    for (const reason of BUILT_IN_AI_PAUSE_REASONS) {
      expect(AiPauseReason.safeParse(reason).success, reason).toBe(true);
    }
    expect(AiState.parse({ ...state, pausedReason: 'sample_limit' }).pausedReason).toBe(
      'sample_limit',
    );
    expect(NotificationData.parse({ kind: 'ai_paused', reason: 'sample_limit' })).toEqual({
      kind: 'ai_paused',
      reason: 'sample_limit',
    });
  });

  it('refuses a malformed reason', () => {
    for (const reason of ['', 'Sample', 'sample-limit', '1limit', 'a'.repeat(41)]) {
      expect(AiPauseReason.safeParse(reason).success, reason).toBe(false);
    }
    expect(NotificationData.safeParse({ kind: 'ai_paused', reason: 'Sample limit' }).success).toBe(
      false,
    );
  });
});
