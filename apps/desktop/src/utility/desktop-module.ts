// SPDX-License-Identifier: AGPL-3.0-only

// Desktop-only server module: reports what the desktop shell provides, so the UI can warn
// before it needs it (e.g. before linking an account whose tokens must be stored).
import { defineModule, type ServerModule } from '@cophrase/server';

export const SECRET_STORAGE_CAPABILITY = 'secretStorage';

export function desktopModule(options: { secretsAvailable: boolean }): ServerModule {
  return defineModule({
    id: 'desktop',
    capabilities: {
      [SECRET_STORAGE_CAPABILITY]: options.secretsAvailable
        ? { version: 1 }
        : { version: 1, enabled: false, reason: 'configuration' },
    },
  });
}
