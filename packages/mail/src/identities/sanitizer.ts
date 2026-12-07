// SPDX-License-Identifier: AGPL-3.0-only

// The identity refresh job imports provider signatures through the reader sanitizer, which the
// host gives the mail module (`MailModuleOptions.sanitize`) while compose jobs are built by the
// sync engine (`createMailSync`), which has no sanitizer. The module binds its sanitizer to its
// engine when it builds its commands (commands.ts); the job looks it up by engine. Without a
// binding (a sync engine used without the module) signatures are not imported: unsanitized
// HTML is never stored.
import type { SanitizeFn } from '../options.ts';
import type { SyncEngine } from '../sync/engine.ts';

const bound = new WeakMap<SyncEngine, SanitizeFn>();

export function bindImportSanitizer(engine: SyncEngine, sanitize: SanitizeFn): void {
  bound.set(engine, sanitize);
}

export function importSanitizer(engine: SyncEngine): SanitizeFn | undefined {
  return bound.get(engine);
}
