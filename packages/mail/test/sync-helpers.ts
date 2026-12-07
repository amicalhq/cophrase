// SPDX-License-Identifier: AGPL-3.0-only

// Sync engine test harness: an in-memory credential provider, a mail app with the engine, and
// helpers to seed mailboxes and drive runs.
import { loadServerConfig } from '@cophrase/config';
import type { MailboxCapabilities } from '@cophrase/contracts';
import { type DatabaseHandle, ensureLocalIdentity, type LocalIdentity } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { ProviderError } from '@cophrase/mail-providers';
import { createEventHub, createServer, type EventHub, localServerIdentity } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type {
  CredentialInvalidReason,
  CredentialProvider,
  MailboxCredentials,
} from '../src/credentials.ts';
import { createMailModule } from '../src/module.ts';
import { createMailbox, mailboxSyncState } from '../src/repository.ts';
import { mailboxes, messages, threads } from '../src/schema.ts';
import { createMailSync, type MailSync, type MailSyncOptions } from '../src/sync/index.ts';
import { scheduleMailboxSync } from '../src/sync/schedule.ts';
import { UNPACED_BUCKETS } from './helpers.ts';

/** Credentials held in memory; `refresh` asks `onRefresh` for the next access token. */
export class FakeCredentials implements CredentialProvider {
  readonly current = new Map<Id<'mbx'>, MailboxCredentials>();
  readonly invalid = new Map<Id<'mbx'>, CredentialInvalidReason>();
  readonly removed = new Set<Id<'mbx'>>();
  refreshes = 0;
  onRefresh: (mailboxId: Id<'mbx'>) => string = () => {
    throw new ProviderError('auth_revoked', 'grant revoked');
  };

  setOAuth(mailboxId: Id<'mbx'>, accessToken: string): void {
    this.current.set(mailboxId, { kind: 'oauth', accessToken, expiresAt: null });
  }

  setPassword(
    mailboxId: Id<'mbx'>,
    credentials: Extract<MailboxCredentials, { kind: 'password' }>,
  ) {
    this.current.set(mailboxId, credentials);
  }

  getCredentials(mailboxId: Id<'mbx'>): Promise<MailboxCredentials> {
    const value = this.current.get(mailboxId);
    if (!value || this.invalid.has(mailboxId)) {
      return Promise.reject(new ProviderError('auth_revoked', 'no credential'));
    }
    return Promise.resolve(value);
  }

  async refresh(mailboxId: Id<'mbx'>): Promise<MailboxCredentials> {
    this.refreshes += 1;
    await Promise.resolve();
    this.setOAuth(mailboxId, this.onRefresh(mailboxId));
    return this.getCredentials(mailboxId);
  }

  markInvalid(mailboxId: Id<'mbx'>, reason: CredentialInvalidReason): Promise<void> {
    this.invalid.set(mailboxId, reason);
    return Promise.resolve();
  }

  remove(mailboxId: Id<'mbx'>): Promise<void> {
    this.removed.add(mailboxId);
    this.current.delete(mailboxId);
    return Promise.resolve();
  }
}

export const CAPABILITIES: Record<'gmail' | 'microsoft' | 'imap', MailboxCapabilities> = {
  gmail: { multiLabel: true, categories: false, folders: false, serverSearch: true, write: false },
  microsoft: {
    multiLabel: false,
    categories: true,
    folders: true,
    serverSearch: true,
    write: false,
  },
  imap: { multiLabel: false, categories: false, folders: true, serverSearch: true, write: false },
};

export interface SyncHarness {
  handle: DatabaseHandle;
  identity: LocalIdentity;
  app: FastifyInstance;
  events: EventHub;
  sync: MailSync;
  credentials: FakeCredentials;
  addMailbox(
    provider: 'gmail' | 'microsoft' | 'imap',
    options?: {
      address?: string;
      providerConfig?: Parameters<typeof createMailbox>[1]['providerConfig'];
    },
  ): Promise<Id<'mbx'>>;
  /** Runs sync slices until the mailbox is idle (next run a poll interval away). */
  runUntilIdle(mailboxId: Id<'mbx'>, maxRuns?: number): Promise<number>;
  close(): Promise<void>;
}

export async function syncHarness(
  handle: DatabaseHandle,
  options: Omit<MailSyncOptions, 'credentials'> = {},
): Promise<SyncHarness> {
  const credentials = new FakeCredentials();
  const identity = await ensureLocalIdentity(handle.db);
  const events = createEventHub({ debounceMs: 1 });
  const sync = createMailSync({
    credentials,
    pollIntervalMs: 60_000,
    buckets: UNPACED_BUCKETS,
    ...options,
  });
  const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
  const app = await createServer({
    config: serverConfig,
    db: handle.db,
    modules: [createMailModule({ sync })],
    deployment: 'embedded',
    serverIdentity: localServerIdentity('embedded', {}, identity),
    events,
  });
  const notify = (organizationId: Id<'org'>, seq: string) =>
    events.notifyChanges(organizationId, seq);
  return {
    handle,
    identity,
    app,
    events,
    sync,
    credentials,
    async addMailbox(provider, extra = {}) {
      return handle.db.transaction(async (tx) => {
        const id = await createMailbox(tx, {
          organizationId: identity.organizationId,
          ownerUserId: identity.userId,
          provider,
          address: extra.address ?? 'user@cophrase.test',
          capabilities: CAPABILITIES[provider],
          authMethod: provider === 'imap' ? 'password' : 'oauth',
          ...(extra.providerConfig ? { providerConfig: extra.providerConfig } : {}),
        });
        await scheduleMailboxSync(tx, { id, organizationId: identity.organizationId });
        return id;
      });
    },
    async runUntilIdle(mailboxId, maxRuns = 200) {
      for (let run = 1; run <= maxRuns; run += 1) {
        const result = await sync.engine.syncMailbox(handle.db, mailboxId, { notify });
        if (result.delayMs !== 0) return run;
      }
      throw new Error('mailbox never became idle');
    },
    async close() {
      await app.close();
      events.close();
    },
  };
}

export async function mailboxRow(handle: DatabaseHandle, id: Id<'mbx'>) {
  const [row] = await handle.db.select().from(mailboxes).where(eq(mailboxes.id, id));
  return row;
}

export async function liveMessages(handle: DatabaseHandle, id: Id<'mbx'>) {
  const rows = await handle.db.select().from(messages).where(eq(messages.mailboxId, id));
  return rows.filter((row) => row.deletedAt === null);
}

export async function threadCount(handle: DatabaseHandle, id: Id<'mbx'>): Promise<number> {
  return (await handle.db.select({ id: threads.id }).from(threads).where(eq(threads.mailboxId, id)))
    .length;
}

export { mailboxSyncState };

/** `count` dates going back from `from` by `stepMs`. */
export function recent(index: number, stepMs = 3_600_000, from = Date.now()): Date {
  return new Date(from - (index + 1) * stepMs);
}
