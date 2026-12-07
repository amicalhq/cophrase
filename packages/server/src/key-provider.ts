// SPDX-License-Identifier: AGPL-3.0-only

// Envelope encryption's root: a key provider wraps and unwraps each workspace's data key under
// a master key (organization-keys.ts). The implementation here, `createEnvKeyProvider`, keeps its
// master keys in the environment. `KeyProvider` is an extension point: an app that composes the
// server can supply its own implementation, for example one backed by a key management service,
// so the master key never enters the process environment. Without a key provider there are no
// per-workspace data keys (`createOrganizationKeys` answers undefined), and the desktop app seals
// secrets with the operating system's keychain instead.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { ServerError } from './errors.ts';

/** A data key wrapped under one master key version. */
export interface WrappedKey {
  /** The master key version that wrapped it (stored beside it in `organization_keys`). */
  masterKeyVersion: number;
  wrapped: Uint8Array;
}

export interface KeyProvider {
  /** Implementation name for logs (`env`, …). */
  readonly id: string;
  /** The version new wraps use. */
  currentVersion(): number;
  /**
   * Learns the current version again, for providers whose current version lives outside
   * the process (it can change while the server runs). The re-wrap job calls it before comparing
   * versions; providers that know their version from configuration leave it out.
   */
  refresh?(): Promise<void>;
  /**
   * Wraps a 256-bit data key under the current master key. `aad` binds it to its owner (the
   * workspace id), so a wrapped key moved to another workspace fails to unwrap.
   */
  wrap(dataKey: Uint8Array, aad: Uint8Array): Promise<WrappedKey>;
  /**
   * Unwraps with the version it names; throws `KeyUnavailableError` when that version is
   * unknown or the key does not open (wrong master key, or `aad` differs).
   */
  unwrap(wrapped: WrappedKey, aad: Uint8Array): Promise<Uint8Array>;
}

/**
 * The key system cannot serve a data key: a master key version is not configured, a wrapped key
 * does not open under it (wrong master key, or a wrapped key moved to another organization), or
 * encrypted secrets are read without their key. A server configuration problem, not a broken
 * credential: callers must not ask users to re-link because of it. Messages never carry key
 * material.
 */
export class KeyUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyUnavailableError';
  }
}

/**
 * The API error for a `KeyUnavailableError`: `internal` (an operator problem), never a prompt to
 * re-link or re-enter a credential.
 */
export function keysUnavailable(): ServerError {
  return new ServerError(
    'internal',
    'Stored credentials cannot be read: the server key configuration is incomplete',
  );
}

/** A versioned master key: 32 bytes and the version stored beside what it wraps. */
export interface MasterKeyEntry {
  version: number;
  key: Uint8Array;
}

const WRAP_IV_BYTES = 12;
const WRAP_TAG_BYTES = 16;
const DATA_KEY_BYTES = 32;

/**
 * The environment key provider: AES-256-GCM under the master keys given, the first entry
 * current. A wrapped key is the IV (12 bytes), the tag (16 bytes), then the encrypted data key.
 */
export function createEnvKeyProvider(masterKeys: readonly MasterKeyEntry[]): KeyProvider {
  if (masterKeys.length === 0) throw new Error('The key provider needs at least one master key');
  const keys = new Map<number, Buffer>();
  for (const entry of masterKeys) {
    if (entry.key.byteLength !== 32) throw new Error('A master key must be 32 bytes');
    if (!Number.isInteger(entry.version) || entry.version < 1 || keys.has(entry.version)) {
      throw new Error('Master key versions must be unique positive integers');
    }
    keys.set(entry.version, Buffer.from(entry.key));
  }
  const current = masterKeys[0]!.version;
  return {
    id: 'env',
    currentVersion: () => current,
    wrap(dataKey, aad) {
      if (dataKey.byteLength !== DATA_KEY_BYTES) {
        return Promise.reject(new Error('A data key must be 32 bytes'));
      }
      const iv = randomBytes(WRAP_IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', keys.get(current)!, iv);
      cipher.setAAD(aad);
      const body = Buffer.concat([cipher.update(dataKey), cipher.final()]);
      return Promise.resolve({
        masterKeyVersion: current,
        wrapped: new Uint8Array(Buffer.concat([iv, cipher.getAuthTag(), body])),
      });
    },
    unwrap(wrapped, aad) {
      const version = wrapped.masterKeyVersion;
      const key = keys.get(version);
      if (!key) {
        return Promise.reject(
          new KeyUnavailableError(`Master key version ${version} is not configured`),
        );
      }
      const data = Buffer.from(wrapped.wrapped);
      try {
        if (data.length !== WRAP_IV_BYTES + WRAP_TAG_BYTES + DATA_KEY_BYTES) throw new Error();
        const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, WRAP_IV_BYTES));
        decipher.setAuthTag(data.subarray(WRAP_IV_BYTES, WRAP_IV_BYTES + WRAP_TAG_BYTES));
        decipher.setAAD(aad);
        const dataKey = Buffer.concat([
          decipher.update(data.subarray(WRAP_IV_BYTES + WRAP_TAG_BYTES)),
          decipher.final(),
        ]);
        return Promise.resolve(new Uint8Array(dataKey));
      } catch {
        return Promise.reject(
          new KeyUnavailableError(`A data key does not open under master key version ${version}`),
        );
      }
    },
  };
}
