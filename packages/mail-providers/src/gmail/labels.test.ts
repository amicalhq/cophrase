// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { ProviderError } from '../adapter.ts';
import { createGmailAdapter } from './adapter.ts';
import { FAKE_ACCESS_TOKEN, GmailFake } from './fake.ts';

function setup() {
  const fake = new GmailFake({ address: 'user@cophrase.test' });
  const adapter = createGmailAdapter(
    {
      credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(FAKE_ACCESS_TOKEN) },
      fetch: fake.fetch,
    },
    { sleep: () => Promise.resolve(), random: () => 0.5, scopes: 'gmail.modify' },
  );
  return { fake, adapter };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    return error instanceof ProviderError ? error.code : String(error);
  }
}

describe('Gmail label creation and rename', () => {
  it('creates a nested user label under its parent and lists it nested', async () => {
    const { fake, adapter } = setup();
    const parent = await adapter.createLabel!('AI');
    const child = await adapter.createLabel!('AI/Receipts');
    expect(fake.labelName(parent.providerId)).toBe('AI');
    expect(fake.labelName(child.providerId)).toBe('AI/Receipts');
    const folders = await adapter.listFolders();
    const listed = folders.find((folder) => folder.providerId === child.providerId);
    expect(listed).toMatchObject({
      name: 'Receipts',
      parentProviderId: parent.providerId,
      type: 'user',
      systemId: null,
    });
  });

  it('maps a taken name (any case) to name_taken and an empty or reserved name to invalid_request', async () => {
    const { fake, adapter } = setup();
    fake.createLabel('ai/receipts');
    expect(await codeOf(adapter.createLabel!('AI/Receipts'))).toBe('name_taken');
    expect(await codeOf(adapter.createLabel!(''))).toBe('invalid_request');
    fake.injectFault({
      status: 400,
      reason: 'invalidArgument',
      match: (request) => request.method === 'POST' && request.path === 'labels',
    });
    expect(await codeOf(adapter.createLabel!('CHAT'))).toBe('invalid_request');
  });

  it('a create whose response was lost and is retried answers name_taken for our own label', async () => {
    const { fake, adapter } = setup();
    fake.injectFault({
      status: 0,
      after: true,
      match: (request) => request.method === 'POST' && request.path === 'labels',
    });
    expect(await codeOf(adapter.createLabel!('AI'))).toBe('name_taken');
    // The label exists once: callers re-list to adopt it.
    expect(fake.labelIdByName('AI')).not.toBeNull();
    expect(fake.labelRequests.filter((request) => request.method === 'POST')).toHaveLength(1);
  });

  it('renames a user label; a taken name is name_taken and a deleted label not_found', async () => {
    const { fake, adapter } = setup();
    const { providerId } = await adapter.createLabel!('AI/Old');
    await adapter.renameLabel!(providerId, 'AI/New');
    expect(fake.labelName(providerId)).toBe('AI/New');
    fake.createLabel('Taken');
    expect(await codeOf(adapter.renameLabel!(providerId, 'taken'))).toBe('name_taken');
    expect(fake.labelName(providerId)).toBe('AI/New');
    fake.deleteLabel(providerId);
    expect(await codeOf(adapter.renameLabel!(providerId, 'AI/Other'))).toBe('not_found');
  });

  it('never renames a system label', async () => {
    const { fake, adapter } = setup();
    expect(await codeOf(adapter.renameLabel!('INBOX', 'Mine'))).toBe('invalid_request');
    expect(fake.labelName('INBOX')).toBe('INBOX');
  });
});
