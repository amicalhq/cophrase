// SPDX-License-Identifier: AGPL-3.0-only

// Mail's part of account removal: the unlink step revokes each owned mailbox's grant before
// purging it, tries again while the provider can't revoke for now, and goes on without it only
// on the removal's last attempt.
import { type DatabaseHandle, ensureLocalIdentity } from '@cophrase/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  RevokeRetryError,
  type CredentialProvider,
  type RevokeOutcome,
} from '../src/credentials.ts';
import { mailLifecycle } from '../src/lifecycle.ts';
import { mailboxes } from '../src/schema.ts';
import { addMailbox, createMailDatabase, DRIVERS } from './helpers.ts';

class RecordingCredentials implements CredentialProvider {
  outcome: RevokeOutcome = 'retry';
  readonly revoked: string[] = [];
  readonly removed: string[] = [];
  getCredentials(): never {
    throw new Error('not used');
  }
  refresh(): never {
    throw new Error('not used');
  }
  markInvalid() {
    return Promise.resolve(false);
  }
  remove(mailboxId: string) {
    this.removed.push(mailboxId);
    return Promise.resolve();
  }
  revoke(mailboxId: string) {
    this.revoked.push(mailboxId);
    return Promise.resolve(this.outcome);
  }
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`mail account removal on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    beforeAll(async () => {
      handle = await createMailDatabase(driver);
    });
    afterAll(async () => {
      await handle?.close();
    });

    it('retries a revocation the provider could not do now, then goes on on the last attempt', async () => {
      const identity = await ensureLocalIdentity(handle.db);
      const mailbox = await addMailbox(handle, identity);
      const credentials = new RecordingCredentials();
      const lifecycle = mailLifecycle({ credentials });
      const scope = {
        db: handle.db,
        organizationId: identity.organizationId,
        userId: identity.userId,
        signal: new AbortController().signal,
      };
      await expect(lifecycle.unlink!(scope)).rejects.toBeInstanceOf(RevokeRetryError);
      // Nothing deleted yet: the credential and the mailbox wait for the retry.
      expect(credentials.removed).toEqual([]);
      const [kept] = await handle.db.select().from(mailboxes).where(eq(mailboxes.id, mailbox.id));
      expect(kept?.status).toBe('removing');

      expect(await lifecycle.unlink!({ ...scope, lastAttempt: true })).toEqual({ done: true });
      expect(credentials.revoked).toEqual([mailbox.id, mailbox.id]);
      expect(credentials.removed).toEqual([mailbox.id]);
      expect(await handle.db.select().from(mailboxes).where(eq(mailboxes.id, mailbox.id))).toEqual(
        [],
      );
    });
  });
}
