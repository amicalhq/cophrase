// SPDX-License-Identifier: AGPL-3.0-only

// Gmail label management for mirrored app labels: `labels.create` and `labels.patch` (rename).
// Only user labels are ever created or renamed here; system labels and categories have fixed ids
// and are never sent. A taken name (409, also for a name differing only in case) is the
// permanent `name_taken`, so a caller can tell a clash from a transient failure.
//
// `labels.create` goes through the write client, which retries network failures and 5xx: a
// create whose response was lost and is then retried answers 409 for our own label. Callers
// that need to tell the two apart record that they started a create before calling (the mirror
// job does) and re-list labels after a `name_taken`.
import { ProviderError } from '../adapter.ts';
import type { GmailHttp, SendOptions } from './http.ts';
import type { GmailLabel } from './types.ts';

const nameTaken: NonNullable<SendOptions['mapError']> = (status) =>
  status === 409 ? new ProviderError('name_taken', 'Gmail label name exists') : undefined;

export function createGmailLabels(http: GmailHttp) {
  return {
    async createLabel(name: string): Promise<{ providerId: string }> {
      if (name.trim() === '') throw new ProviderError('invalid_request', 'Empty label name');
      const response = await http.request('POST', http.url('labels'), 'labels.create', {
        body: JSON.stringify({
          name,
          labelListVisibility: 'labelShow',
          messageListVisibility: 'show',
        }),
        contentType: 'application/json',
        mapError: nameTaken,
      });
      const label = (await response!.json()) as Partial<GmailLabel>;
      if (typeof label.id !== 'string' || label.id === '') {
        throw new ProviderError('provider', 'Gmail labels.create: no label id');
      }
      return { providerId: label.id };
    },

    async renameLabel(providerId: string, name: string): Promise<void> {
      if (name.trim() === '') throw new ProviderError('invalid_request', 'Empty label name');
      await http.request(
        'PATCH',
        http.url(`labels/${encodeURIComponent(providerId)}`),
        'labels.patch',
        { body: JSON.stringify({ name }), contentType: 'application/json', mapError: nameTaken },
      );
    },
  };
}
