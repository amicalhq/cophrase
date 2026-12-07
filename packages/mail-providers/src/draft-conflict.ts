// SPDX-License-Identifier: AGPL-3.0-only

// A provider draft that changed since the reference the caller holds: Graph refuses an update
// whose `If-Match` names an old `changeKey` (412), and a send of a draft "known to hold our
// version" (`upToDate`) refuses when the provider's current version is another (Graph
// `changeKey`, Gmail message ID). Nothing was saved or sent; the caller applies its conflict rule.
import { ProviderError } from './adapter.ts';

export class DraftConflictError extends ProviderError {
  constructor(message = 'The provider draft changed since it was last read') {
    super('invalid_request', message);
    this.name = 'DraftConflictError';
  }
}
