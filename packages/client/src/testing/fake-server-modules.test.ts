// SPDX-License-Identifier: AGPL-3.0-only

import { COMPOSE_COMMANDS, DEMO_COMMANDS } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { FakeServer, type FakeModule } from './fake-server.ts';

/** A neutral sample module: one capability, one command, one route. */
function reportsModule(): FakeModule {
  const reports: string[] = [];
  return {
    id: 'reports',
    capabilities: () => ({ reports: { version: 1 } }),
    command: (command) =>
      command.type === 'reports.add'
        ? {
            id: command.id,
            status: 'applied',
            result: { count: reports.push(String((command.payload as { name: string }).name)) },
          }
        : undefined,
    route: ({ method, path }) =>
      method === 'GET' && path === '/v1/reports'
        ? {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: { reports: [...reports] },
          }
        : undefined,
  };
}

describe('FakeServer modules', () => {
  it('adds a capability, answers its command and serves its route', async () => {
    const server = new FakeServer({ modules: [reportsModule()] });
    const capabilities = await server.handle({ method: 'GET', path: '/v1/capabilities' });
    expect(capabilities.body).toMatchObject({ capabilities: { reports: { version: 1 } } });

    const added = await server.externalCommand('reports.add', { name: 'weekly' });
    expect(added).toMatchObject({ status: 'applied', result: { count: 1 } });

    const listed = await server.handle({ method: 'GET', path: '/v1/reports' });
    expect(listed).toMatchObject({ status: 200, body: { reports: ['weekly'] } });
  });

  it('leaves what it does not answer to the server', async () => {
    const server = new FakeServer({ modules: [reportsModule()] });
    expect(await server.externalCommand('other.thing', {})).toMatchObject({
      status: 'rejected',
      error: { code: 'bad_request' },
    });
    expect(await server.handle({ method: 'GET', path: '/v1/unknown' })).toMatchObject({
      status: 404,
    });
  });

  it('reports no extra capability without modules', async () => {
    const server = new FakeServer();
    const { body } = await server.handle({ method: 'GET', path: '/v1/capabilities' });
    expect(Object.keys((body as { capabilities: object }).capabilities)).toEqual(['demoNotes']);
  });

  it('keeps a built-in capability over a module of the same name', async () => {
    const server = new FakeServer({
      modules: [{ id: 'clash', capabilities: () => ({ demoNotes: { version: 9 } }) }],
    });
    const { body } = await server.handle({ method: 'GET', path: '/v1/capabilities' });
    expect(body).toMatchObject({ capabilities: { demoNotes: { version: 1 } } });
  });

  it('refuses two modules with one id', () => {
    expect(() => new FakeServer({ modules: [reportsModule(), reportsModule()] })).toThrow(
      /same|two|id/i,
    );
  });

  it('lists its scopes in the session, grants them and serves their rows', async () => {
    const boards: FakeModule = {
      id: 'boards',
      scopes: () => [{ type: 'board', id: 'board_1' }],
      accessible: (type, id) => type === 'board' && id === 'board_1',
      snapshotRows: (entity, type, id) =>
        entity === 'card' && type === 'board'
          ? [{ entityId: `${id}:c1`, revision: 1, data: { title: 'First card' } }]
          : undefined,
    };
    const server = new FakeServer({ modules: [boards] });
    const session = await server.handle({ method: 'GET', path: '/v1/session' });
    expect((session.body as { scopes: unknown[] }).scopes).toContainEqual({
      type: 'board',
      id: 'board_1',
    });
    const rows = await server.handle({
      method: 'GET',
      path: '/v1/snapshot?entity=card&scopeType=board&scopeId=board_1',
    });
    expect(rows.body).toMatchObject({ rows: [{ entityId: 'board_1:c1' }], hasMore: false });
    const other = await server.handle({
      method: 'GET',
      path: '/v1/snapshot?entity=card&scopeType=board&scopeId=board_2',
    });
    expect(other.status).toBe(403);
  });

  it('is attached to the server once it is built, reading its mail and change log', () => {
    let mailboxes = -1;
    const counter: FakeModule = {
      id: 'counter',
      attach: (server) => {
        mailboxes = server.mail?.mailboxes.length ?? 0;
        server.appendChange({
          scopeType: 'user',
          scopeId: server.userId,
          entity: 'counter',
          entityId: 'c1',
          op: 'upsert',
          revision: 1,
          data: { mailboxes },
        });
      },
    };
    const server = new FakeServer({ mail: { threads: 2, fixtures: false }, modules: [counter] });
    expect(mailboxes).toBeGreaterThan(0);
    expect(server.changeLog.at(-1)).toMatchObject({ entity: 'counter', data: { mailboxes } });
  });

  it('refuses a command before it is applied, built-in or not', async () => {
    const seen: string[] = [];
    const quiet: FakeModule = {
      id: 'quiet-hours',
      checkCommand: (command) => {
        seen.push(command.type);
        return command.type === COMPOSE_COMMANDS.sendDraft
          ? { code: 'conflict', message: 'Quiet hours', details: { reason: 'quiet_hours' } }
          : undefined;
      },
    };
    const server = new FakeServer({ mail: { threads: 2, fixtures: false }, modules: [quiet] });
    const refused = await server.externalCommand(COMPOSE_COMMANDS.sendDraft, { id: newId('drf') });
    expect(refused).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict', details: { reason: 'quiet_hours' } },
    });
    const note = await server.externalCommand(DEMO_COMMANDS.create, {
      id: newId('dmn'),
      text: 'Hi',
    });
    expect(note).toMatchObject({ status: 'applied' });
    expect(seen).toEqual([COMPOSE_COMMANDS.sendDraft, DEMO_COMMANDS.create]);
  });

  it('answers before the built-in fakes when it asks to be first', async () => {
    const draftId = newId('drf');
    const route = (body: unknown) => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body,
    });
    const answer = (module: Partial<FakeModule>): FakeModule => ({
      id: 'drafts',
      route: ({ path }) =>
        path === `/v1/mail/drafts/${draftId}` ? route({ from: 'module' }) : undefined,
      ...module,
    });
    const late = new FakeServer({ mail: { threads: 2, fixtures: false }, modules: [answer({})] });
    expect(await late.handle({ method: 'GET', path: `/v1/mail/drafts/${draftId}` })).toMatchObject({
      status: 404,
    });
    const early = new FakeServer({
      mail: { threads: 2, fixtures: false },
      modules: [answer({ first: true })],
    });
    expect(await early.handle({ method: 'GET', path: `/v1/mail/drafts/${draftId}` })).toMatchObject(
      { status: 200, body: { from: 'module' } },
    );
  });
});
