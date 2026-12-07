// SPDX-License-Identifier: AGPL-3.0-only

// Hooks the server offers modules: events addressed to a list of users (in process and on the
// wire, where a process reading only wire version 1 drops them), mailbox grants, and `audit()` reaching installed
// modules' sinks.
import { ChangesResponse, SessionResponse, type ServerEvent } from '@cophrase/contracts';
import { appendChanges, type NewChange, ensureLocalIdentity } from '@cophrase/db';
import { createTestPglite } from '@cophrase/db/testing';
import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import {
  audit,
  coarseClientAddress,
  installModuleAccess,
  moduleMailboxGrants,
  type AuditRecord,
} from '../src/access.ts';
import { encodeFanoutMessage, readFanoutMessage } from '../src/events-postgres.ts';
import {
  MAX_FANOUT_RECIPIENTS,
  createEventHub,
  type EventFanout,
  type FanoutMessage,
} from '../src/events.ts';
import { moduleMigrations } from '../src/boot.ts';
import { defineModule } from '../src/module.ts';
import { createServer } from '../src/server.ts';
import { localServerIdentity } from '../src/identity.ts';
import { testConfig } from './helpers.ts';

const event = (seq: number): ServerEvent => ({ type: 'changes', seq: String(seq) });

describe('events addressed to a list of users', () => {
  it('reaches only listed subscribers, never anonymous ones', () => {
    const hub = createEventHub();
    const org = newId('org');
    const [a, b, c] = [newId('usr'), newId('usr'), newId('usr')];
    const got = { a: 0, b: 0, c: 0, anon: 0 };
    hub.subscribe(org, () => (got.a += 1), { userId: a });
    hub.subscribe(org, () => (got.b += 1), { userId: b });
    hub.subscribe(org, () => (got.c += 1), { userId: c });
    hub.subscribe(org, () => (got.anon += 1));
    hub.publish(org, event(1), { userIds: [a, b] });
    hub.publish(org, event(2), { userIds: [] });
    expect(got).toEqual({ a: 1, b: 1, c: 0, anon: 0 });
    hub.close();
  });

  it('splits long lists and refuses a user and a list together', () => {
    const sent: FanoutMessage[] = [];
    const fanout: EventFanout = {
      kind: 'spy',
      publish: (message) => sent.push(message),
      subscribe: () => () => undefined,
      close: () => Promise.resolve(),
    };
    const hub = createEventHub({ fanout });
    const org = newId('org');
    const many = Array.from({ length: MAX_FANOUT_RECIPIENTS * 2 + 1 }, () => newId('usr'));
    hub.publish(org, event(1), { userIds: [...many, many[0]!] });
    expect(sent.map((message) => message.userIds?.length)).toEqual([200, 200, 1]);
    expect(() => hub.publish(org, event(2), { userId: many[0]!, userIds: [many[1]!] })).toThrow();
    hub.close();
  });

  it('goes on the wire as version 2, which version 1 readers never see', () => {
    const organizationId = newId('org');
    const userIds = [newId('usr'), newId('usr')];
    const [body] = encodeFanoutMessage('origin', 1, {
      organizationId,
      event: event(1),
      userIds,
    })!;
    const wire = JSON.parse(body!) as { v: number; m: unknown };
    expect(wire.v).toBe(2);
    expect(readFanoutMessage(wire.m, 2)).toMatchObject({ organizationId, userIds });
    // A list in a version 1 payload is not trusted: it would otherwise reach every member.
    expect(readFanoutMessage(wire.m, 1)).toBeUndefined();
    const [plain] = encodeFanoutMessage('origin', 2, {
      organizationId,
      event: { type: 'changes', seq: '1' },
    })!;
    expect((JSON.parse(plain!) as { v: number }).v).toBe(1);
  });
});

describe('module access and audit hooks', () => {
  it('collects grants and audit records from installed modules only, until removed', async () => {
    const mailboxId = newId('mbx');
    const records: AuditRecord[] = [];
    const module = defineModule({
      id: 'grants-test',
      mailboxAccess: () => Promise.resolve([{ mailboxId, rights: ['read'] }]),
      auditSink: (_tx, record) => {
        records.push(record);
        return Promise.resolve();
      },
    });
    const ctx = { userId: newId('usr'), organizationId: newId('org'), role: 'member' } as const;
    const db = {} as never;
    expect(await moduleMailboxGrants(ctx as never, db)).toEqual([]);
    const remove = installModuleAccess([module]);
    const removeAgain = installModuleAccess([module]);
    expect(await moduleMailboxGrants(ctx as never, db)).toEqual([{ mailboxId, rights: ['read'] }]);
    await audit(db, {
      organizationId: ctx.organizationId,
      action: 'sample.created',
      actor: `user:${ctx.userId}`,
      targetType: 'sample',
      targetId: 'sample-1',
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      action: 'sample.created',
      changes: {},
      clientAddress: null,
    });
    await expect(
      audit(db, {
        organizationId: ctx.organizationId,
        action: 'sample.created',
        actor: 'someone',
        targetType: 'sample',
        targetId: 'x',
      }),
    ).rejects.toThrow();
    remove();
    expect(await moduleMailboxGrants(ctx as never, db)).toHaveLength(1);
    removeAgain();
    expect(await moduleMailboxGrants(ctx as never, db)).toEqual([]);
    await audit(db, {
      organizationId: ctx.organizationId,
      action: 'sample.created',
      actor: 'system',
      targetType: 'sample',
      targetId: 'x',
    });
    expect(records).toHaveLength(1);
  });

  it('refuses a malformed action even when no sink is installed', async () => {
    await expect(
      audit({} as never, {
        organizationId: newId('org'),
        action: 'Sample created' as `${string}.${string}`,
        actor: 'system',
        targetType: 'sample',
        targetId: 'x',
      }),
    ).rejects.toThrow();
  });

  it('coarsens client addresses', () => {
    expect(coarseClientAddress('203.0.113.77')).toBe('203.0.113.0/24');
    expect(coarseClientAddress('::ffff:203.0.113.77')).toBe('203.0.113.0/24');
    expect(coarseClientAddress('2001:db8:85a3:8d3:1319:8a2e:370:7348')).toBe('2001:db8:85a3::/48');
    expect(coarseClientAddress(null)).toBeNull();
  });
});

describe('scope grants limited to some entities', () => {
  it('stay limited when another module grants the same scope whole', async () => {
    const mailboxId = newId('mbx');
    const whole = defineModule({
      id: 'whole-grant',
      scopeAccess: () => [{ type: 'mailbox', id: mailboxId }],
    });
    const limited = defineModule({
      id: 'limited-grant',
      scopeAccess: () => [
        { type: 'mailbox', id: mailboxId, entities: ['thread'] },
        { type: 'mailbox', id: mailboxId, entities: ['label'] },
      ],
    });
    const handle = await createTestPglite({ modules: moduleMigrations([]) });
    try {
      for (const modules of [
        [whole, limited],
        [limited, whole],
      ]) {
        const serverConfig = testConfig();
        const app = await createServer({
          config: serverConfig,
          db: handle.db,
          modules,
          deployment: 'embedded',
          serverIdentity: localServerIdentity('embedded', {}, await ensureLocalIdentity(handle.db)),
        });
        const session = SessionResponse.parse(
          (await app.inject({ method: 'GET', url: '/v1/session' })).json(),
        );
        expect(session.scopes.find((scope) => scope.id === mailboxId)?.entities?.sort()).toEqual([
          'label',
          'thread',
        ]);
        await app.close();
      }
    } finally {
      await handle.close();
    }
  });
});

describe('scope types a module adds', () => {
  it('reach the change feed and snapshots only for the scopes the caller was granted', async () => {
    const boards = defineModule({
      id: 'board-grant',
      scopeAccess: () => [{ type: 'board', id: 'board_1' }],
      entities: [
        {
          name: 'card',
          read: (_ctx, scope) =>
            Promise.resolve({
              rows: [{ entityId: `${scope.id}_card`, revision: 1, data: {} }],
              hasMore: false,
            }),
        },
      ],
    });
    const handle = await createTestPglite({ modules: moduleMigrations([]) });
    try {
      const identity = await ensureLocalIdentity(handle.db);
      const serverConfig = testConfig();
      const app = await createServer({
        config: serverConfig,
        db: handle.db,
        modules: [boards],
        deployment: 'embedded',
        serverIdentity: localServerIdentity('embedded', {}, identity),
      });
      const card = (scopeId: string, entityId: string): NewChange => ({
        scopeType: 'board',
        scopeId,
        entity: 'card',
        entityId,
        op: 'upsert',
        revision: 1,
        actor: 'system:test',
        data: { id: entityId },
      });
      await handle.db.transaction((tx) =>
        appendChanges(tx, identity.organizationId as never, [
          card('board_1', 'card_1'),
          card('board_2', 'card_2'),
        ]),
      );
      const feed = ChangesResponse.parse(
        (await app.inject({ method: 'GET', url: '/v1/changes?cursor=0&limit=100' })).json(),
      );
      const cards = feed.changes.filter((change) => change.entity === 'card');
      expect(cards.map((change) => change.entityId)).toEqual(['card_1']);
      const snapshot = (scopeId: string) =>
        app.inject({
          method: 'GET',
          url: `/v1/snapshot?entity=card&scopeType=board&scopeId=${scopeId}`,
        });
      expect((await snapshot('board_1')).statusCode).toBe(200);
      expect((await snapshot('board_2')).statusCode).toBe(403);
      await app.close();
    } finally {
      await handle.close();
    }
  });
});
