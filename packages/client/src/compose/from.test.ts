// SPDX-License-Identifier: AGPL-3.0-only

import type { SendAsAlias } from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { fromGroups, newMailFrom, parseLastFrom } from './from.ts';

const work = { id: newId('mbx'), address: 'me@work.test', displayName: 'Work' };
const home = { id: newId('mbx'), address: 'me@home.test', displayName: null };

function alias(mailboxId: Id<'mbx'>, address: string, isPrimary = false): SendAsAlias {
  return {
    id: newId('sas'),
    mailboxId,
    address,
    displayName: null,
    replyTo: null,
    isPrimary,
    isDefault: isPrimary,
    verified: true,
    source: 'provider',
    defaultSignatureId: null,
    revision: 1,
  };
}

const workPrimary = alias(work.id, 'me@work.test', true);
const sales = alias(work.id, 'sales@work.test');
const homePrimary = alias(home.id, 'me@home.test', true);
const aliases = [sales, homePrimary, workPrimary];

describe('fromGroups', () => {
  it('groups every address by account in mailbox order, the primary address first', () => {
    const groups = fromGroups([work, home], aliases);
    expect(groups.map((group) => group.mailbox.id)).toEqual([work.id, home.id]);
    expect(groups[0]!.aliases).toEqual([workPrimary, sales]);
  });

  it('leaves out mailboxes being removed and aliases of mailboxes not linked', () => {
    expect(fromGroups([{ ...home, status: 'removing' }, work], aliases)).toHaveLength(1);
    expect(fromGroups([home], aliases).flatMap((group) => group.aliases)).toEqual([homePrimary]);
  });
});

describe('newMailFrom (default From of new mail)', () => {
  it('uses the address the user last picked while it still exists', () => {
    const last = { mailboxId: home.id, aliasId: homePrimary.id };
    expect(newMailFrom(last, [work, home], aliases)).toEqual(last);
  });

  it('falls back to the default mailbox (null) when the pick is gone or there is none', () => {
    expect(newMailFrom(null, [work, home], aliases)).toBeNull();
    expect(
      newMailFrom({ mailboxId: home.id, aliasId: homePrimary.id }, [work], aliases),
    ).toBeNull();
    expect(
      newMailFrom({ mailboxId: home.id, aliasId: sales.id }, [work, home], aliases),
    ).toBeNull();
  });

  it('reads a stored pick leniently', () => {
    const last = { mailboxId: home.id, aliasId: homePrimary.id };
    expect(parseLastFrom(JSON.stringify(last))).toEqual(last);
    expect(parseLastFrom('{"mailboxId":"x","aliasId":1}')).toBeNull();
    expect(parseLastFrom('not json')).toBeNull();
    expect(parseLastFrom(null)).toBeNull();
  });
});
