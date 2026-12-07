// SPDX-License-Identifier: AGPL-3.0-only

import { MAIL_COMMANDS, type Transport, type TransportResponse } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { createApiClient } from '../api.ts';
import { acceptProposal, undoMailCommand } from './api.ts';

function answering(result: unknown) {
  const transport: Transport = {
    request(request) {
      const { id } = request.body as { id: string };
      return Promise.resolve({
        status: 200,
        headers: {},
        body: { id, status: 'applied', result },
      } as TransportResponse);
    },
    subscribe: () => () => {},
    blobUrl: (path) => path,
  };
  return createApiClient(transport);
}

describe('acceptProposal', () => {
  it('is a success only when the proposal was accepted', async () => {
    const commandId = newId('cmd');
    const accepted = await acceptProposal(
      answering({ commandId, state: 'accepted' }),
      newId('prp'),
    );
    expect(accepted).toEqual({ ok: true, result: { commandId, state: 'accepted' } });
  });

  it('reports a proposal whose command failed as a failure, with nothing to undo', async () => {
    const failed = await acceptProposal(
      answering({ commandId: newId('cmd'), state: 'failed' }),
      newId('prp'),
    );
    expect(failed).toMatchObject({
      ok: false,
      error: { details: { code: 'proposal_failed', state: 'failed' } },
    });
  });
});

/** A server that applies an accept with `commandId`, then answers each undo with `undo`. */
function recording(commandId: string, undo: (body: { id: string }) => unknown) {
  const sent: { type: string; payload: unknown }[] = [];
  const transport: Transport = {
    request(request) {
      const body = request.body as { id: string; type: string; payload: unknown };
      sent.push({ type: body.type, payload: body.payload });
      const answer =
        body.type === MAIL_COMMANDS.undo
          ? undo(body)
          : { id: body.id, status: 'applied', result: { commandId, state: 'accepted' } };
      return Promise.resolve({ status: 200, headers: {}, body: answer });
    },
    subscribe: () => () => {},
    blobUrl: (path) => path,
  };
  return { api: createApiClient(transport), sent };
}

describe('undo from an accepted proposal', () => {
  it("undoes exactly the accepted proposal's command", async () => {
    const commandId = newId('cmd');
    const { api, sent } = recording(commandId, (body) => ({
      id: body.id,
      status: 'applied',
      result: { skipped: [] },
    }));
    const accepted = await acceptProposal(api, newId('prp'));
    expect(accepted.ok).toBe(true);
    const undo = await undoMailCommand(
      api,
      (accepted as Extract<typeof accepted, { ok: true }>).result.commandId,
    );
    expect(undo).toEqual({ ok: true, result: { skipped: [] } });
    expect(sent.map((s) => s.type)).toEqual(['ai.proposal.accept', MAIL_COMMANDS.undo]);
    expect(sent[1]!.payload).toEqual({ commandIds: [commandId] });
  });

  it('reports a refused undo as a failure with the reason', async () => {
    const { api } = recording(newId('cmd'), (body) => ({
      id: body.id,
      status: 'rejected',
      error: { code: 'not_found', message: 'Nothing to undo' },
    }));
    expect(await undoMailCommand(api, newId('cmd'))).toEqual({
      ok: false,
      error: { code: 'not_found', message: 'Nothing to undo' },
    });
  });
});
