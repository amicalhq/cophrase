// SPDX-License-Identifier: AGPL-3.0-only

import { createSanitizer, type SanitizeOptions } from '../src/index.ts';

export const sanitizer = createSanitizer({ policyVersion: 'test-1' });

export const blockOptions: SanitizeOptions = {
  rewriteUrl: (kind, ref) => `cophrase://msg/m1/${kind}/${ref}`,
  remoteImages: 'block',
};

export const allowOptions: SanitizeOptions = { ...blockOptions, remoteImages: 'allow' };
