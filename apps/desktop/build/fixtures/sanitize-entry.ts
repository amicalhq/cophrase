// SPDX-License-Identifier: AGPL-3.0-only

// Bundled by utility-bundle.test.ts: the sanitizer as the utility process loads it.
import { createSanitizer } from '@cophrase/sanitize';

export function check(): string {
  const sanitizer = createSanitizer({ policyVersion: 'test' });
  const result = sanitizer.sanitize('<p><b>bold</b><img src="x" onerror="alert(1)"></p>', {
    rewriteUrl: () => '',
    remoteImages: 'block',
  });
  return result.html;
}
