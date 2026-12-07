// SPDX-License-Identifier: AGPL-3.0-only

// Credential storage in `public.secrets`. Plaintext exists only in memory: a `SecretCipher` turns
// it into ciphertext before any row is written. The desktop app encrypts in the main process with
// safeStorage (OS keychain). A server outside the app (`deployment: 'remote'`) has two formats: the
// direct format (`createKeyCipher`), sealed with AES-256-GCM under one server key, and the envelope
// format (`createEnvelopeCipher`), sealed with AES-256-GCM under a per-organization data key that
// the key provider wraps under a master key. With both keys configured, the envelope cipher reads
// both and re-seals direct-format secrets under envelope encryption, on read and by a sweep job
// (key rotation). Values, ciphertext and keys never appear in logs or errors.
//
// Row binding: every ciphertext is bound to its row (`<secretId>:<organizationId>:<kind>`), so a
// ciphertext copied into another row, organization or kind does not open. The context is sealed
// inside the encrypted plaintext (`{ ctx, value }`) for every cipher, since safeStorage takes no
// associated data; the AES-GCM ciphers also authenticate it as AAD.
import {
  insideTransaction,
  secrets,
  type Database,
  type Executor,
  type ScopeOrganizationId,
  organizationScope,
  trustedScope,
} from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { KeyUnavailableError, type OrganizationKeys } from '@cophrase/server';
import { eq, type SQL } from 'drizzle-orm';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/** What a ciphertext is bound to. */
export interface SecretBinding {
  organizationId: Id<'org'>;
  /** The row context (`<secretId>:<organizationId>:<kind>`), authenticated as AAD. */
  context: string;
  /**
   * The executor for key lookups when the caller is inside a transaction (on an embedded
   * database a second connection would wait for it); default the cipher's own database.
   */
  db?: Executor | undefined;
}

export interface SecretCipher {
  /** Seals `plaintext`; `keyVersion` is stored in `secrets.key_version`. */
  encrypt(
    plaintext: string,
    binding: SecretBinding,
  ): Promise<{ ciphertext: Uint8Array; keyVersion: number }>;
  /**
   * `keyVersion` is the row's. `shouldReEncrypt` when the ciphertext is in another format than
   * the one this cipher seals or under a rotated key (the caller writes a fresh ciphertext). Throws `SecretUnreadableError`
   * when the ciphertext cannot be read, and `KeyUnavailableError` (from `@cophrase/server`)
   * when the server's keys are missing or wrong.
   */
  decrypt(
    ciphertext: Uint8Array,
    binding: SecretBinding & { keyVersion: number },
  ): Promise<{ plaintext: string; shouldReEncrypt: boolean }>;
  /** Binds the cipher to the server's database, for ciphers that keep keys there. */
  attach?(db: Database): void;
}

/**
 * A stored secret cannot be read: its key version is unknown, the key is wrong, the ciphertext
 * was tampered with or belongs to another row. The credential is unusable and must be re-linked.
 */
export class SecretUnreadableError extends Error {
  constructor(message = 'A stored credential cannot be read') {
    super(message);
    this.name = 'SecretUnreadableError';
  }
}

/** Default `key_version` of the direct format's server key (safeStorage ciphertext is version 1). */
export const SERVER_KEY_VERSION = 2;

/** First ciphertext byte of the direct format (sealed under one server key). */
export const DIRECT_FORMAT = 1;
/** First ciphertext byte of the envelope format (sealed under the organization's data key). */
export const ENVELOPE_FORMAT = 2;

const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface KeyEntry {
  version: number;
  key: Uint8Array;
}

/** AES-256-GCM. Layout: format byte, 12-byte random IV, 16-byte tag, ciphertext. */
function gcmSeal(format: number, key: Uint8Array, plaintext: string, aad: string): Uint8Array {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return new Uint8Array(Buffer.concat([Buffer.from([format]), iv, cipher.getAuthTag(), body]));
}

/** Opens `gcmSeal` output; throws `SecretUnreadableError` on any failure. */
function gcmOpen(format: number, key: Uint8Array, ciphertext: Uint8Array, aad: string): string {
  const data = Buffer.from(ciphertext);
  if (data.length < 1 + IV_BYTES + TAG_BYTES || data[0] !== format) {
    throw new SecretUnreadableError();
  }
  try {
    const iv = data.subarray(1, 1 + IV_BYTES);
    const tag = data.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    return Buffer.concat([
      decipher.update(data.subarray(1 + IV_BYTES + TAG_BYTES)),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new SecretUnreadableError();
  }
}

/**
 * The direct format: AES-256-GCM with 32-byte keys, format byte 1. New ciphertext uses
 * `key`/`keyVersion`; `previous` keys still decrypt (and ask for re-encryption). Tampered or
 * foreign ciphertext, or a wrong row context, fails to decrypt. The organization is not used.
 * Envelope encryption (`createEnvelopeCipher`) reads this format and re-seals it.
 */
export function createKeyCipher(
  key: Uint8Array,
  options: { keyVersion?: number; previous?: readonly KeyEntry[] } = {},
): SecretCipher {
  const keyVersion = options.keyVersion ?? SERVER_KEY_VERSION;
  const keys = new Map<number, Buffer>();
  for (const entry of [{ version: keyVersion, key }, ...(options.previous ?? [])]) {
    if (entry.key.byteLength !== 32) throw new Error('A secrets key must be 32 bytes');
    if (keys.has(entry.version)) throw new Error('Secrets key versions must be unique');
    keys.set(entry.version, Buffer.from(entry.key));
  }
  const current = keys.get(keyVersion)!;
  return {
    encrypt(plaintext, binding) {
      return Promise.resolve({
        ciphertext: gcmSeal(DIRECT_FORMAT, current, plaintext, binding.context),
        keyVersion,
      });
    },
    decrypt(ciphertext, binding) {
      // A throw inside the executor (`SecretUnreadableError`) rejects.
      return new Promise((resolve) => {
        const secretKey = keys.get(binding.keyVersion);
        // A key version the server does not have is a configuration problem, not the credential's.
        if (!secretKey) {
          throw new KeyUnavailableError(
            `A stored credential uses key version ${binding.keyVersion}, which this server has no key for`,
          );
        }
        const plaintext = gcmOpen(DIRECT_FORMAT, secretKey, ciphertext, binding.context);
        resolve({ plaintext, shouldReEncrypt: binding.keyVersion !== keyVersion });
      });
    },
  };
}

/** The envelope cipher; `direct` reads rows in the direct format. */
export interface EnvelopeCipher extends SecretCipher {
  readonly keys: OrganizationKeys;
  readonly direct: SecretCipher | undefined;
  attach(db: Database): void;
}

/**
 * Envelope encryption: AES-256-GCM under the organization's data key (format byte 2,
 * `key_version` the data key's generation), the row context as AAD. The data key is created on
 * the organization's first secret. Rows in the direct format (byte 1) open with `direct`
 * (`createKeyCipher`) and ask to be re-sealed; without `direct` they raise `KeyUnavailableError`,
 * a configuration problem rather than a broken credential.
 */
export function createEnvelopeCipher(options: {
  keys: OrganizationKeys;
  direct?: SecretCipher | undefined;
}): EnvelopeCipher {
  const { keys, direct } = options;
  return {
    keys,
    direct,
    attach(db) {
      keys.attach(db);
    },
    async encrypt(plaintext, binding) {
      const dataKey = await keys.current(binding.organizationId, binding.db);
      return {
        ciphertext: gcmSeal(ENVELOPE_FORMAT, dataKey.key, plaintext, binding.context),
        keyVersion: dataKey.generation,
      };
    },
    async decrypt(ciphertext, binding) {
      const format = ciphertext[0];
      if (format === DIRECT_FORMAT) {
        if (!direct) {
          throw new KeyUnavailableError(
            'A stored credential is in the direct format and this server has no key for it',
          );
        }
        const opened = await direct.decrypt(ciphertext, binding);
        return { plaintext: opened.plaintext, shouldReEncrypt: true };
      }
      if (format !== ENVELOPE_FORMAT) throw new SecretUnreadableError();
      const dataKey = await keys.find(binding.organizationId, binding.db);
      if (!dataKey || dataKey.generation !== binding.keyVersion) {
        throw new SecretUnreadableError('A stored credential uses an unknown key');
      }
      return {
        plaintext: gcmOpen(ENVELOPE_FORMAT, dataKey.key, ciphertext, binding.context),
        shouldReEncrypt: false,
      };
    },
  };
}

export function isEnvelopeCipher(cipher: SecretCipher | undefined): cipher is EnvelopeCipher {
  return cipher !== undefined && 'keys' in cipher && 'direct' in cipher;
}

/** Identifies a secret row; the ciphertext is bound to it. */
export interface SecretRef {
  id: Id<'sec'>;
  organizationId: Id<'org'>;
  /** The owning user or organization. */
  owner: Id<'usr'> | Id<'org'>;
  kind: string;
}

/** A fresh ref for a secret about to be written (the id is chosen before encrypting). */
export function newSecretRef(input: Omit<SecretRef, 'id'>): SecretRef {
  return { ...input, id: newId('sec') };
}

/** Ciphertext ready to be written, bound to `ref`; produced outside any transaction. */
export interface SealedSecret {
  ref: SecretRef;
  ciphertext: Uint8Array;
  keyVersion: number;
}

function contextOf(ref: SecretRef): string {
  return `${ref.id}:${ref.organizationId}:${ref.kind}`;
}

export async function encryptFor(
  cipher: SecretCipher,
  ref: SecretRef,
  plaintextValue: string,
  db?: Executor,
): Promise<SealedSecret> {
  const context = contextOf(ref);
  const envelope = JSON.stringify({ ctx: context, value: plaintextValue });
  const { ciphertext, keyVersion } = await cipher.encrypt(envelope, {
    organizationId: ref.organizationId,
    context,
    db,
  });
  return { ref, ciphertext, keyVersion };
}

/**
 * Seals `value` for `ref`. Pass `db` when sealing inside a transaction, so a data key lookup or
 * creation uses that transaction's connection instead of a second one.
 */
export function seal(
  cipher: SecretCipher,
  ref: SecretRef,
  value: unknown,
  db?: Executor,
): Promise<SealedSecret> {
  return encryptFor(cipher, ref, JSON.stringify(value), db);
}

/** Secret kinds written by the mail module. */
export const SECRET_KIND = {
  oauthGrant: 'mail.oauth_grant',
  imapPassword: 'mail.imap_password',
  oauthClientSecret: 'mail.oauth_client_secret',
} as const;

export async function insertSecret(db: Executor, sealed: SealedSecret): Promise<Id<'sec'>> {
  const { ref } = sealed;
  await db.insert(secrets).values(
    organizationScope(trustedScope(ref.organizationId)).values({
      id: ref.id,
      owner: ref.owner,
      kind: ref.kind,
      ciphertext: sealed.ciphertext,
      keyVersion: sealed.keyVersion,
    }),
  );
  return ref.id;
}

/**
 * The row `ref` names: its id, workspace, owner and kind all match. A ref names the workspace
 * its secret belongs to (the mailbox's or client's, read in that workspace), and the secret is
 * sealed to it, so a ref for another workspace opens nothing.
 */
function matches(ref: SecretRef, ...conditions: SQL[]) {
  return organizationScope(trustedScope(ref.organizationId)).where(
    secrets,
    eq(secrets.id, ref.id),
    eq(secrets.owner, ref.owner),
    eq(secrets.kind, ref.kind),
    ...conditions,
  );
}

/** Overwrites an existing secret (sealed for the same ref). False when the row is gone. */
export async function replaceSecret(db: Executor, sealed: SealedSecret): Promise<boolean> {
  const rows = await db
    .update(secrets)
    .set({ ciphertext: sealed.ciphertext, keyVersion: sealed.keyVersion })
    .where(matches(sealed.ref))
    .returning({ id: secrets.id });
  return rows.length > 0;
}

/**
 * Re-seals in place only while the row still holds `previous`: a write that replaced the secret
 * meanwhile (a token refresh) wins over the re-seal of the value read before it.
 */
export async function resealSecret(
  db: Executor,
  sealed: SealedSecret,
  previous: Uint8Array,
): Promise<boolean> {
  const rows = await db
    .update(secrets)
    .set({ ciphertext: sealed.ciphertext, keyVersion: sealed.keyVersion })
    .where(matches(sealed.ref, eq(secrets.ciphertext, previous)))
    .returning({ id: secrets.id });
  return rows.length > 0;
}

export async function deleteSecret(
  db: Executor,
  organizationId: ScopeOrganizationId,
  id: Id<'sec'>,
): Promise<void> {
  await db
    .delete(secrets)
    .where(organizationScope(organizationId).where(secrets, eq(secrets.id, id)));
}

/** Default for a failed lazy re-seal: a warning without any secret, ciphertext or key. */
function warnResealFailed(error: unknown): void {
  console.warn(
    JSON.stringify({
      level: 'warn',
      msg: 'a stored credential was read but not re-sealed; the sweep will retry',
      err: error instanceof Error ? error.name : 'error',
    }),
  );
}

/** Decrypts a row's ciphertext and checks the sealed context; the JSON value as a string. */
export async function openRow(
  db: Executor,
  cipher: SecretCipher,
  ref: SecretRef,
  row: { ciphertext: Uint8Array; keyVersion: number },
): Promise<{ value: string; shouldReEncrypt: boolean }> {
  const context = contextOf(ref);
  // Ciphers throw `SecretUnreadableError` for a credential that does not open; anything else
  // (`KeyUnavailableError`, a database error while loading a data key) passes through, so a
  // transient failure never marks a credential for re-linking.
  const { plaintext, shouldReEncrypt } = await cipher.decrypt(row.ciphertext, {
    organizationId: ref.organizationId,
    context,
    keyVersion: row.keyVersion,
    db,
  });
  try {
    const envelope = JSON.parse(plaintext) as { ctx?: unknown; value?: unknown };
    if (envelope.ctx !== context || typeof envelope.value !== 'string') throw new Error();
    return { value: envelope.value, shouldReEncrypt };
  } catch {
    throw new SecretUnreadableError('A stored credential belongs to another record');
  }
}

/**
 * Reads and decrypts the secret `ref` names (id, organization, owner and kind must all match),
 * parsed as JSON. Undefined when no such row exists. Throws `SecretUnreadableError` when it
 * cannot be read, and `KeyUnavailableError` when the server's keys are missing or wrong (not a
 * reason to re-link). A ciphertext in the direct format or under a rotated key is re-sealed with
 * the current one, unless the row changed meanwhile. The re-seal is best effort and only outside
 * a transaction (a failed statement would abort the caller's): a failure is reported to
 * `onResealError` and left to the sweep; the read still succeeds.
 */
export async function openSecret<T>(
  db: Executor,
  cipher: SecretCipher,
  ref: SecretRef,
  options: { onResealError?: (error: unknown) => void } = {},
): Promise<T | undefined> {
  const [row] = await db
    .select({ ciphertext: secrets.ciphertext, keyVersion: secrets.keyVersion })
    .from(secrets)
    .where(matches(ref));
  if (!row) return undefined;
  const { value, shouldReEncrypt } = await openRow(db, cipher, ref, row);
  if (shouldReEncrypt && !insideTransaction()) {
    try {
      await resealSecret(db, await encryptFor(cipher, ref, value, db), row.ciphertext);
    } catch (error) {
      (options.onResealError ?? warnResealFailed)(error);
    }
  }
  return JSON.parse(value) as T;
}

/** What the `self` broker stores for an OAuth mailbox. */
export interface OAuthGrantSecret {
  v: 1;
  refreshToken: string;
  accessToken: string | null;
  /** Epoch ms; null when unknown. */
  expiresAt: number | null;
  scope: string | null;
}

export interface PasswordSecret {
  v: 1;
  password: string;
  /**
   * The separate SMTP password (with `providerConfig.smtpUsername`), kept in the mailbox's own
   * credential so it shares its binding, key rotation and deletion.
   */
  smtpPassword?: string;
}
