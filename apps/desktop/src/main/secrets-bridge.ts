// SPDX-License-Identifier: AGPL-3.0-only

// The secrets bridge: safeStorage is a main-process API, so the utility process encrypts and
// decrypts through these calls. Values are never logged, and errors never include them.
import { safeStorage } from 'electron';
import type { RpcHandlers } from '../shared/rpc.ts';

export type SecretStorageStatus =
  { available: true } | { available: false; reason: 'unavailable' | 'no-keyring' };

/**
 * Checks once at startup whether secrets can be protected. On Linux without a keyring,
 * safeStorage falls back to a hard-coded key; that counts as unavailable outside test mode
 * rather than storing secrets that only look encrypted.
 */
export async function probeSecretStorage(options: {
  testMode: boolean;
}): Promise<SecretStorageStatus> {
  try {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) {
      return { available: false, reason: 'unavailable' };
    }
  } catch {
    return { available: false, reason: 'unavailable' };
  }
  if (
    process.platform === 'linux' &&
    safeStorage.getSelectedStorageBackend() === 'basic_text' &&
    !options.testMode
  ) {
    return { available: false, reason: 'no-keyring' };
  }
  return { available: true };
}

function assertAvailable(status: SecretStorageStatus) {
  if (!status.available) {
    throw new Error(
      status.reason === 'no-keyring'
        ? 'No OS keyring is available to protect secrets'
        : 'OS-backed encryption is not available',
    );
  }
}

export interface DecryptResult {
  plaintext: string;
  /** The key was rotated: store a fresh ciphertext. */
  shouldReEncrypt: boolean;
}

export function secretsHandlers(status: SecretStorageStatus): RpcHandlers {
  return {
    async encrypt(params: { plaintext: unknown }): Promise<Uint8Array> {
      if (typeof params?.plaintext !== 'string') throw new Error('plaintext must be a string');
      assertAvailable(status);
      // A copy: posting a view of a pooled Buffer would clone the whole pool.
      return Uint8Array.from(await safeStorage.encryptStringAsync(params.plaintext));
    },
    async decrypt(params: { ciphertext: unknown }): Promise<DecryptResult> {
      if (!(params?.ciphertext instanceof Uint8Array)) throw new Error('ciphertext must be bytes');
      assertAvailable(status);
      const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(
        Buffer.from(params.ciphertext),
      );
      return { plaintext: result, shouldReEncrypt };
    },
  };
}
