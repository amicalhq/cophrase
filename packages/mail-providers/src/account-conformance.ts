// SPDX-License-Identifier: AGPL-3.0-only

// Shared conformance for the account features the provider holds (automatic replies, the user's
// own contacts). Gmail and Graph run it against their fakes through a small scenario driver.
import type { ContactFields } from '@cophrase/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { ProviderError, type MailAdapter, type ProviderAutoReply } from './adapter.ts';

export interface AccountFeatureDriver {
  /** A contact created by another client; returns its provider id. */
  addContact(fields: { name: string; emails: string[] }): Promise<string>;
  /** The grant loses the automatic replies scope: reads and writes answer 403. */
  refuseAutoReplies(): Promise<void>;
  /** The grant is read-only for contacts: writes answer 403. */
  refuseContactWrites(): Promise<void>;
}

export interface AccountFeatureSetup {
  adapter: MailAdapter;
  driver: AccountFeatureDriver;
  teardown(): Promise<void>;
}

async function providerError(promise: Promise<unknown>): Promise<ProviderError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ProviderError);
  return error as ProviderError;
}

const contact = (overrides: Partial<ContactFields> = {}): ContactFields => ({
  name: 'Ann Lee',
  emails: ['ann@example.test'],
  phones: [{ number: '+1 555 0100', type: 'mobile' }],
  company: 'Example Co',
  note: 'Met at the conference',
  ...overrides,
});

export function runAccountFeatureConformance(
  name: string,
  setup: () => Promise<AccountFeatureSetup>,
): void {
  describe(`${name} account features conformance`, () => {
    let current: AccountFeatureSetup | null = null;
    const open = async () => {
      current = await setup();
      return current;
    };
    afterEach(async () => {
      await current?.teardown();
      current = null;
    });

    it('reads, turns on and turns off automatic replies', async () => {
      const { adapter } = await open();
      const supports = adapter.autoReplySupport!;
      expect(supports).toBeDefined();
      expect((await adapter.getAutoReply!()).enabled).toBe(false);

      const on: ProviderAutoReply = {
        enabled: true,
        subject: supports.subject ? 'Away this week' : null,
        message: 'I am away until Monday.\n\nFor anything urgent, call the office.',
        startAt: '2026-12-21T09:00:00.000Z',
        endAt: '2027-01-04T09:00:00.000Z',
        contactsOnly: supports.contactsOnly,
      };
      expect(await adapter.setAutoReply!(on)).toEqual(on);
      expect(await adapter.getAutoReply!()).toEqual(on);

      const off = await adapter.setAutoReply!({ ...on, enabled: false });
      expect(off.enabled).toBe(false);
      expect(off.message).toBe(on.message);
      expect((await adapter.getAutoReply!()).enabled).toBe(false);
    });

    it('keeps an open-ended reply on, or refuses a one-sided schedule', async () => {
      const { adapter } = await open();
      const always: ProviderAutoReply = {
        enabled: true,
        subject: null,
        message: 'Out of office',
        startAt: null,
        endAt: null,
        contactsOnly: false,
      };
      expect(await adapter.setAutoReply!(always)).toEqual(always);
      const oneSided = { ...always, startAt: '2026-12-21T09:00:00.000Z' };
      if (adapter.autoReplySupport!.openSchedule) {
        expect(await adapter.setAutoReply!(oneSided)).toEqual(oneSided);
      } else {
        expect((await providerError(adapter.setAutoReply!(oneSided))).code).toBe('invalid_request');
      }
    });

    it('answers not_supported when the grant lacks the automatic replies scope', async () => {
      const { adapter, driver } = await open();
      await driver.refuseAutoReplies();
      expect((await providerError(adapter.getAutoReply!())).code).toBe('not_supported');
    });

    it('creates a contact, finds it by any address, and updates it', async () => {
      const { adapter } = await open();
      expect(await adapter.findContact!('ann@example.test')).toBeNull();

      const created = await adapter.createContact!(contact());
      expect(created).toMatchObject(contact());
      expect(created.id).not.toBe('');

      const found = await adapter.findContact!('ANN@example.test');
      expect(found).toEqual(created);

      const changed = contact({
        name: 'Ann Lee-Park',
        emails: ['ann@example.test', 'ann.park@example.test'],
        phones: [{ number: '+1 555 0199', type: 'work' }],
        company: null,
        note: null,
      });
      const updated = await adapter.updateContact!(created.id, changed);
      expect(updated).toEqual({ id: created.id, ...changed });
      expect(await adapter.findContact!('ann.park@example.test')).toEqual(updated);
    });

    it('finds contacts made elsewhere and only exact addresses', async () => {
      const { adapter, driver } = await open();
      const id = await driver.addContact({ name: 'Bo Chen', emails: ['bo@example.test'] });
      expect((await adapter.findContact!('bo@example.test'))?.id).toBe(id);
      expect(await adapter.findContact!('bo@example.tes')).toBeNull();
      expect(await adapter.findContact!('b@example.test')).toBeNull();
    });

    it('refuses an update of a contact that is gone, and writes without the scope', async () => {
      const { adapter, driver } = await open();
      const created = await adapter.createContact!(contact());
      expect((await providerError(adapter.updateContact!(`${created.id}0`, contact()))).code).toBe(
        'not_found',
      );
      await driver.refuseContactWrites();
      expect((await providerError(adapter.createContact!(contact()))).code).toBe('not_supported');
    });
  });
}
