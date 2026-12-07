// SPDX-License-Identifier: AGPL-3.0-only

import {
  COMPOSE_COMMANDS,
  UPLOAD_PART_BYTES,
  type CommandResponse,
  type DraftDetail,
  type SendAsAlias,
  type SendDraftResult,
  type SnapshotResponse,
  type UnsendDraftResult,
} from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { FakeServer } from './fake-server.ts';

function setup() {
  const server = new FakeServer({ mail: { threads: 4, fixtures: false } });
  let now = Date.parse('2026-11-04T10:00:00Z');
  server.clock = () => now;
  const transport = server.transport();
  const command = async (type: string, payload: unknown, expectedRevision?: number) => {
    const response = await transport.request({
      method: 'POST',
      path: '/v1/commands',
      body: {
        id: newId('cmd'),
        type,
        payload,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      },
    });
    return response.body as CommandResponse;
  };
  return { server, transport, command, advance: (ms: number) => (now += ms) };
}

describe('fake compose', () => {
  it('creates, saves with revision checks, sends with the undo window and unsends', async () => {
    const { server, transport, command, advance } = setup();
    const id = newId('drf');
    const created = await command(COMPOSE_COMMANDS.createDraft, {
      id,
      kind: 'new',
      to: [{ email: 'ann@example.test' }],
    });
    expect(created).toMatchObject({ status: 'applied' });
    const detail = (created as { result: DraftDetail }).result;
    expect(detail.draft).toMatchObject({ state: 'editing', revision: 1 });

    const body = { doc: { type: 'doc' }, html: '<p>Hi Ann</p>', text: 'Hi Ann' };
    expect(await command(COMPOSE_COMMANDS.saveDraft, { id, patch: { body } }, 1)).toMatchObject({
      status: 'applied',
      result: { revision: 2, snippet: 'Hi Ann' },
    });
    expect(
      await command(COMPOSE_COMMANDS.saveDraft, { id, patch: { subject: 'x' } }, 1),
    ).toMatchObject({
      status: 'rejected',
      error: { code: 'revision_mismatch', details: { current: { revision: 2 } } },
    });
    const read = await transport.request({ method: 'GET', path: `/v1/mail/drafts/${id}` });
    expect((read.body as DraftDetail).body).toEqual(body);

    const sent = await command(COMPOSE_COMMANDS.sendDraft, { id });
    const result = (sent as { result: SendDraftResult }).result;
    expect(Date.parse(result.sendAt) - Date.parse('2026-11-04T10:00:00Z')).toBe(10_000);
    const unsent = await command(COMPOSE_COMMANDS.unsendDraft, { id });
    expect((unsent as { result: UnsendDraftResult }).result).toMatchObject({ outcome: 'unsent' });

    await command(COMPOSE_COMMANDS.sendDraft, { id });
    advance(10_000);
    expect(server.compose!.deliverDue().map((draft) => draft.id)).toEqual([id]);
    const late = await command(COMPOSE_COMMANDS.unsendDraft, { id });
    expect((late as { result: UnsendDraftResult }).result).toEqual({
      outcome: 'too_late',
      state: 'sent',
    });
  });

  it('returns a failed draft to editing on save, and pushes on close', async () => {
    const { server, command } = setup();
    const id = newId('drf');
    await command(COMPOSE_COMMANDS.createDraft, { id, kind: 'new' });
    await command(COMPOSE_COMMANDS.sendDraft, { id });
    const failed = server.compose!.failSend(id, 'invalid_recipient');
    expect(failed.failure?.code).toBe('invalid_recipient');
    expect(
      await command(
        COMPOSE_COMMANDS.saveDraft,
        { id, patch: { subject: 'Fixed' }, push: 'now' },
        failed.revision,
      ),
    ).toMatchObject({
      status: 'applied',
      result: { state: 'editing', failure: null, providerSync: 'synced' },
    });
  });

  it('assembles a chunked upload and checks its sha256', async () => {
    const { transport } = setup();
    const bytes = new Uint8Array(UPLOAD_PART_BYTES + 10).map((_, i) => i % 251);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    const id = newId('upl');
    const created = await transport.request({
      method: 'POST',
      path: '/v1/uploads',
      body: {
        id,
        filename: 'data.bin',
        mimeType: 'application/octet-stream',
        size: bytes.length,
        sha256,
      },
    });
    expect(created.body).toMatchObject({ parts: 2, partSize: UPLOAD_PART_BYTES });
    for (const [n, part] of [
      bytes.subarray(0, UPLOAD_PART_BYTES),
      bytes.subarray(UPLOAD_PART_BYTES),
    ].entries()) {
      const put = await transport.request({
        method: 'PUT',
        path: `/v1/uploads/${id}/parts/${n}`,
        body: part,
      });
      expect(put.status).toBe(200);
    }
    const done = await transport.request({ method: 'POST', path: `/v1/uploads/${id}/complete` });
    expect(done.body).toMatchObject({ size: bytes.length, inlineImage: false });
  });

  it('serves aliases per mailbox and ranks sent-to contacts first', async () => {
    const { server, transport } = setup();
    const mailbox = server.mail!.mailboxes[0]!;
    const snapshot = await transport.request({
      method: 'GET',
      path: `/v1/snapshot?entity=send_as_alias&scopeType=mailbox&scopeId=${mailbox.id}`,
    });
    const rows = (snapshot.body as SnapshotResponse).rows.map((row) => row.data as SendAsAlias);
    expect(rows).toEqual([expect.objectContaining({ address: mailbox.address, isPrimary: true })]);

    server.identity!.seedContacts([
      { address: 'annabel@example.test', receivedCount: 9 },
      { address: 'ann@example.test', name: 'Ann', sentCount: 2 },
    ]);
    const suggest = await transport.request({
      method: 'GET',
      path: '/v1/mail/contacts/suggest?q=ann',
    });
    expect(suggest.body).toMatchObject({
      suggestions: [{ address: 'ann@example.test' }, { address: 'annabel@example.test' }],
    });
  });
});
