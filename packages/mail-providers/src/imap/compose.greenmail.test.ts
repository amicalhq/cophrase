// SPDX-License-Identifier: AGPL-3.0-only

// IMAP compose against Greenmail: the shared compose conformance cases with UIDPLUS, MOVE only,
// and neither, plus what the replace order guarantees on each (one visible draft, no
// bare EXPUNGE ever, sync shows one draft without `#hash8`), and the Sent copy with a scripted
// SMTP server (a server that saves Sent itself, a reply lost after DATA, an unreachable server).
import { ImapFlow } from 'imapflow';
import SMTPConnection from 'nodemailer/lib/smtp-connection';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SendRefusedError, type OutgoingMessage, type ProviderDraftRef } from '../adapter.ts';
import { runAdapterComposeConformance, type ComposeInput } from '../conformance.ts';
import { buildOutgoingMessage } from '../mime-build.ts';
import { buildRawMessage } from '../mime.ts';
import { createImapAdapter } from './adapter.ts';
import type { ImapAdapterOptions, ImapMailAdapter } from './adapter.ts';
import type { MaskableCapability } from './connection.ts';
import { SmtpNotSentError } from './smtp.ts';
import {
  GREENMAIL_USER,
  GreenmailDriver,
  greenmailEnabled,
  startGreenmail,
} from './testing/greenmail.ts';
import type { Greenmail } from './testing/greenmail.ts';
import {
  createTestCertificate,
  startScriptedSmtpServer,
  type ScriptedSmtpServer,
} from './testing/smtp-server.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const VARIANTS: Array<{ label: string; mask: MaskableCapability[] }> = [
  { label: 'imap compose (UIDPLUS)', mask: [] },
  { label: 'imap compose (MOVE only)', mask: ['UIDPLUS'] },
  { label: 'imap compose (neither)', mask: ['UIDPLUS', 'MOVE'] },
];

let counter = 0;

function outgoing(input: ComposeInput): OutgoingMessage {
  return buildOutgoingMessage({
    ...input,
    replyTo: [],
    attachments: input.attachments.map((a) => ({
      filename: a.filename,
      mimeType: a.mimeType,
      size: a.content.byteLength,
      inline: a.inline,
      contentId: a.contentId,
      // eslint-disable-next-line @typescript-eslint/require-await
      async *open() {
        yield a.content;
      },
    })),
  });
}

function draftInput(subject: string, rfcMessageId?: string): ComposeInput {
  counter += 1;
  return {
    kind: 'new',
    rfcMessageId: rfcMessageId ?? `<draft.${counter}.${Date.now().toString(36)}@cophrase.test>`,
    from: { name: 'Test User', email: GREENMAIL_USER },
    to: [{ name: 'Bob', email: 'bob@example.test' }],
    cc: [],
    bcc: [],
    subject,
    html: `<p>${subject}</p>`,
    text: subject,
    inReplyTo: null,
    references: [],
    parent: null,
    attachments: [],
  };
}

describe.runIf(greenmailEnabled())('IMAP compose on Greenmail', () => {
  let server: Greenmail;
  const adapters: ImapMailAdapter[] = [];
  /** IMAP commands sent by adapters, by name (`UID EXPUNGE`, `APPEND`, ...). */
  const sent: string[] = [];
  const sizeLimit = { bytes: 0 };

  /** Records each command a client sends (ImapFlow's internal `exec`). */
  const recordingClient: ImapAdapterOptions['createClient'] = (options) => {
    const client = new ImapFlow(options);
    const internal = client as unknown as {
      exec: (command: string, ...rest: unknown[]) => unknown;
    };
    const exec = internal.exec.bind(client);
    internal.exec = (command: string, ...rest: unknown[]) => {
      sent.push(command.toUpperCase());
      return exec(command, ...rest);
    };
    return client;
  };

  /** Greenmail has no SIZE: tests lower the limit the client sees after EHLO. */
  const limitedConnection = (options: SMTPConnection.Options) => {
    const connection = new SMTPConnection(options);
    const connect = connection.connect.bind(connection);
    connection.connect = (callback) =>
      connect((error) => {
        if (!error && sizeLimit.bytes > 0)
          (connection as unknown as { _maxAllowedSize: number })._maxAllowedSize = sizeLimit.bytes;
        callback?.(error);
      });
    return connection;
  };

  const newAdapter = (options: ImapAdapterOptions = {}, smtpPort?: number) => {
    const adapter = createImapAdapter(
      {
        credentials: {
          kind: 'password',
          username: server.user,
          getPassword: () => Promise.resolve(server.password),
          imap: { host: server.host, port: server.imapPort, security: 'tls' },
        },
      },
      {
        // Greenmail's self-signed test certificates (IMAP and SMTP).
        tls: { rejectUnauthorized: false },
        createClient: recordingClient,
        smtp: {
          credentials: () =>
            Promise.resolve({
              server: { host: server.host, port: smtpPort ?? server.smtpPort, security: 'tls' },
              username: server.user,
              password: server.password,
            }),
        },
        smtpTransport: {
          tls: { rejectUnauthorized: false },
          extraPorts: [smtpPort ?? server.smtpPort],
          connectionTimeout: 5_000,
          createConnection: limitedConnection,
        },
        ...options,
      },
    );
    adapters.push(adapter);
    return adapter;
  };

  beforeAll(async () => {
    server = await startGreenmail();
  });
  afterAll(async () => {
    await Promise.all(adapters.map((a) => a.close()));
    await server?.stop();
  });

  for (const { label, mask } of VARIANTS) {
    // A draft proves nothing about an SMTP send, so the cases run send-first (`providerDrafts`
    // off: `findSent` never answers `not_sent` for a draft); draft behaviour is tested below.
    runAdapterComposeConformance(
      label,
      () => {
        sizeLimit.bytes = 0;
        const adapter = newAdapter({ maskCapabilities: mask });
        const driver = new GreenmailDriver(server, {
          setMaxMessageBytes: (bytes) => {
            sizeLimit.bytes = bytes;
          },
        });
        return Promise.resolve({
          adapter,
          driver,
          teardown: async () => {
            sizeLimit.bytes = 0;
            await adapter.close();
            await driver.close();
          },
        });
      },
      { model: 'folders', address: GREENMAIL_USER, compose: { outgoing, providerDrafts: false } },
    );

    describe(`${label}: drafts`, () => {
      let driver: GreenmailDriver;
      let adapter: ImapMailAdapter;

      beforeEach(async () => {
        driver = new GreenmailDriver(server);
        await driver.reset();
        adapter = newAdapter({ maskCapabilities: mask });
        await adapter.listFolders();
        sent.length = 0;
      });

      it('replaces a draft leaving one visible copy, by the variant’s removal path', async () => {
        const first = draftInput('Draft v1');
        const v1 = await adapter.saveDraft!(outgoing(first));
        expect(v1.ref).toMatchObject({
          provider: 'imap',
          folder: 'Drafts',
          rfcMessageId: first.rfcMessageId,
        });
        const v2 = await adapter.saveDraft!(outgoing({ ...first, subject: 'Draft v2' }), v1.ref);
        expect(v2.version).not.toBe(v1.version);
        expect(await driver.drafts()).toEqual([
          { subject: 'Draft v2', rfcMessageId: first.rfcMessageId },
        ]);
        const copies = await driver.draftCopies();
        const old = copies.find((c) => String(c.uid) === v1.version);
        const trash = (await driver.find(first.rfcMessageId)).filter((f) => f.folder === 'Trash');
        if (mask.length === 0) {
          expect(old).toBeUndefined(); // UID STORE \Deleted + UID EXPUNGE of that UID
          expect(trash).toEqual([]);
        } else if (mask.length === 1) {
          expect(old).toBeUndefined(); // UID MOVE to Trash
          expect(trash).toHaveLength(1);
        } else {
          expect(old).toMatchObject({ deleted: true }); // hidden, never expunged
          expect(sent).not.toContain('UID EXPUNGE');
        }
        // Never a bare EXPUNGE, on any server.
        expect(sent).not.toContain('EXPUNGE');
        expect(await adapter.getDraft!(v2.ref)).toMatchObject({ version: v2.version });
        expect(adapter.capabilities.draftSync).toBe('provider');
      });

      it('shows one draft to sync across a replace, never a #hash8 pair', async () => {
        const reader = newAdapter({ maskCapabilities: mask });
        await reader.listFolders();
        let cursor = await reader.getStartCursor('Drafts');
        const input = draftInput('Synced v1');
        const v1 = await adapter.saveDraft!(outgoing(input));
        let result = await reader.sync(cursor, 'Drafts');
        if (result.status !== 'ok') throw new Error('cursor expired');
        const draftId = `${input.rfcMessageId}#draft`;
        expect(
          result.changes.map((c) => (c.type === 'upsert' ? c.message.providerMessageId : c.type)),
        ).toEqual([draftId]);
        cursor = result.cursor;
        await adapter.saveDraft!(outgoing({ ...input, subject: 'Synced v2' }), v1.ref);
        result = await reader.sync(cursor, 'Drafts');
        if (result.status !== 'ok') throw new Error('cursor expired');
        // The new version arrives under the same identity; the old one's removal deletes nothing.
        expect(result.changes.filter((c) => c.type === 'delete')).toEqual([]);
        const upserts = result.changes.flatMap((c) => (c.type === 'upsert' ? [c.message] : []));
        expect(upserts.map((m) => [m.providerMessageId, m.subject])).toEqual([
          [draftId, 'Synced v2'],
        ]);
        const listed = await reader.listMessages({ limit: 10 }, 'Drafts');
        expect(listed.messages.map((m) => [m.providerMessageId, m.subject, m.draft])).toEqual([
          [draftId, 'Synced v2', true],
        ]);
        expect(listed.messages[0]!.providerMessageId).not.toMatch(/#[0-9a-f]{8}$/);
      });

      it('removes only its own previous UID, verified by Message-ID', async () => {
        const mine = draftInput('Mine');
        const saved = await adapter.saveDraft!(outgoing(mine));
        const theirs = await driver.addMessage(
          {
            from: { email: GREENMAIL_USER },
            to: [],
            subject: 'Another draft',
            date: new Date(),
            text: 'x',
          },
          'Drafts',
        );
        const [their] = await driver.locate(theirs);
        // A stale reference naming the other draft's UID: its Message-ID does not match.
        const stale: ProviderDraftRef = {
          ...(saved.ref as Extract<ProviderDraftRef, { provider: 'imap' }>),
          uid: String(their!.uid),
        };
        await adapter.saveDraft!(outgoing({ ...mine, subject: 'Mine v2' }), stale);
        const subjects = (await driver.drafts()).map((d) => d.subject).sort();
        // The other draft survives; our v1 was not named, so it stays too (one draft to sync).
        expect(subjects).toEqual(['Another draft', 'Mine', 'Mine v2']);
        expect(sent).not.toContain('EXPUNGE');
      });

      it('gets, lists and deletes drafts', async () => {
        const a = await adapter.saveDraft!(outgoing(draftInput('Listed A')));
        const bInput = draftInput('Listed B');
        let b = await adapter.saveDraft!(outgoing(bInput));
        b = await adapter.saveDraft!(outgoing({ ...bInput, subject: 'Listed B2' }), b.ref);
        const listed = await adapter.listDrafts!();
        expect(listed.nextPageToken).toBeNull();
        expect(
          listed.drafts
            .map((d) => d.ref)
            .sort(
              (x, y) => Number((x as { uid: string }).uid) - Number((y as { uid: string }).uid),
            ),
        ).toEqual([a.ref, b.ref]);
        await adapter.deleteDraft!(b.ref);
        expect(await adapter.getDraft!(b.ref)).toBeNull();
        expect((await driver.drafts()).map((d) => d.subject)).toEqual(['Listed A']);
        await adapter.deleteDraft!(b.ref); // already gone: harmless
        await driver.discardDraftElsewhere((a.ref as { rfcMessageId: string }).rfcMessageId);
        expect(await adapter.getDraft!(a.ref)).toBeNull();
        expect(sent).not.toContain('EXPUNGE');
      });

      it('deletes only up to the linked version, never a newer copy saved elsewhere', async () => {
        const input = draftInput('Ours');
        const saved = await adapter.saveDraft!(outgoing(input));
        // Another client saves an edit of the same draft (same Message-ID) meanwhile.
        await (
          await driver.admin()
        ).append(
          'Drafts',
          buildRawMessage({
            from: { email: GREENMAIL_USER },
            to: [],
            subject: 'Edited elsewhere',
            date: new Date(),
            text: 'newer text',
            messageId: input.rfcMessageId,
          }),
          ['\\Draft', '\\Seen'],
        );
        await adapter.deleteDraft!(saved.ref);
        expect(await driver.drafts()).toEqual([
          { subject: 'Edited elsewhere', rfcMessageId: input.rfcMessageId },
        ]);
        // The newer copy is the draft now.
        expect(await adapter.getDraft!(saved.ref)).not.toBeNull();
        expect(sent).not.toContain('EXPUNGE');
      });

      it('sends after drafting: the Sent copy keeps the plain Message-ID', async () => {
        const input = draftInput('Draft then send');
        await adapter.saveDraft!(outgoing(input));
        const receipt = await adapter.send!(outgoing(input));
        expect(receipt).toMatchObject({
          providerMessageId: input.rfcMessageId,
          rfcMessageId: input.rfcMessageId,
        });
        expect(await driver.sentCopies(input.rfcMessageId)).toEqual([
          expect.objectContaining({ seen: true }),
        ]);
        const [copy] = await adapter.getMessages([receipt.providerMessageId]);
        expect(copy).toMatchObject({
          draft: false,
          placements: [expect.objectContaining({ folderProviderId: 'Sent' })],
        });
        expect(sent).not.toContain('EXPUNGE');
      });
    });
  }

  describe('Sent copy with a scripted SMTP server', () => {
    let smtp: ScriptedSmtpServer;
    let driver: GreenmailDriver;

    beforeAll(async () => {
      smtp = await startScriptedSmtpServer(
        { mode: 'tls', username: GREENMAIL_USER, password: 'unused' },
        createTestCertificate(),
      );
    });
    afterAll(async () => {
      await smtp?.close();
    });
    beforeEach(async () => {
      driver = new GreenmailDriver(server);
      await driver.reset();
      smtp.script.password = server.password;
      smtp.script.finalReply = undefined;
      smtp.script.mailReply = undefined;
      smtp.script.onAccepted = undefined;
      smtp.accepted.length = 0;
    });

    const scripted = () => newAdapter({}, smtp.port);

    it('finds the copy a server saved itself and appends none', async () => {
      smtp.script.onAccepted = async (message) => {
        await driver.appendRaw(message.data, 'Sent');
      };
      const adapter = scripted();
      const input = draftInput('Saved by the server');
      const receipt = await adapter.send!(outgoing(input));
      expect(await driver.sentCopies(input.rfcMessageId)).toHaveLength(1);
      expect(await adapter.findSent!({ rfcMessageId: input.rfcMessageId })).toMatchObject({
        providerMessageId: receipt.providerMessageId,
      });
    });

    it('a reply lost after DATA is unknown, never not sent, and appends nothing', async () => {
      smtp.script.finalReply = () => 'drop';
      const adapter = scripted();
      const input = draftInput('Lost reply');
      const lost = adapter.send!(outgoing(input));
      await expect(lost).rejects.toMatchObject({ code: 'network' });
      await expect(lost).rejects.not.toBeInstanceOf(SmtpNotSentError);
      expect(smtp.accepted).toHaveLength(1);
      expect(await driver.sentCopies(input.rfcMessageId)).toEqual([]);
      expect(await adapter.findSent!({ rfcMessageId: input.rfcMessageId })).toBe('unknown');
    });

    it('a send that never reached the server says so in its error; findSent never guesses', async () => {
      const adapter = newAdapter({}, 1);
      const input = draftInput('Offline');
      const offline = adapter.send!(outgoing(input));
      await expect(offline).rejects.toBeInstanceOf(SmtpNotSentError);
      await expect(offline).rejects.toMatchObject({ notSent: true, code: 'network' });
      // The proof travels with the error (the send pipeline requeues it), not in adapter
      // memory: another runner may have sent meanwhile, so findSent only reads the Sent folder.
      expect(await adapter.findSent!({ rfcMessageId: input.rfcMessageId })).toBe('unknown');

      smtp.script.mailReply = () => '550 5.7.1 Sender not allowed';
      const refused = scripted().send!(outgoing(draftInput('Alias')));
      await expect(refused).rejects.toBeInstanceOf(SendRefusedError);
      await expect(refused).rejects.toMatchObject({ reason: 'identity_refused' });
    });
  });
});
