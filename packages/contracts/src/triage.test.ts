// SPDX-License-Identifier: Apache-2.0

import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import {
  ArchiveThreadsPayload,
  MAX_TRIAGE_TARGETS,
  MailView,
  SenderMatch,
  SetReadPayload,
  SetThreadLabelsPayload,
  UndoPayload,
  UnsubscribeResult,
  ViewClause,
} from './index.ts';

describe('triage contracts', () => {
  it('caps targets per command', () => {
    const ids = (n: number) => Array.from({ length: n }, () => newId('thr'));
    expect(
      ArchiveThreadsPayload.safeParse({ threadIds: ids(MAX_TRIAGE_TARGETS), archived: true })
        .success,
    ).toBe(true);
    expect(
      ArchiveThreadsPayload.safeParse({ threadIds: ids(MAX_TRIAGE_TARGETS + 1), archived: true })
        .success,
    ).toBe(false);
    expect(ArchiveThreadsPayload.safeParse({ threadIds: [], archived: true }).success).toBe(false);
  });

  it('takes threads or messages for read and star, never both', () => {
    expect(SetReadPayload.safeParse({ threadIds: [newId('thr')], read: true }).success).toBe(true);
    expect(SetReadPayload.safeParse({ messageIds: [newId('msg')], read: false }).success).toBe(
      true,
    );
    expect(
      SetReadPayload.safeParse({
        threadIds: [newId('thr')],
        messageIds: [newId('msg')],
        read: true,
      }).success,
    ).toBe(false);
  });

  it('rejects empty and contradictory label changes', () => {
    const label = newId('lbl');
    expect(SetThreadLabelsPayload.safeParse({ threadIds: [newId('thr')] }).success).toBe(false);
    expect(
      SetThreadLabelsPayload.safeParse({ threadIds: [newId('thr')], add: [label], remove: [label] })
        .success,
    ).toBe(false);
    expect(
      SetThreadLabelsPayload.parse({ threadIds: [newId('thr')], add: [label] }).remove,
    ).toEqual([]);
  });

  it('undoes by command ids or by group', () => {
    expect(UndoPayload.safeParse({ commandIds: [newId('cmd')] }).success).toBe(true);
    expect(UndoPayload.safeParse({ undoGroupId: newId('udg') }).success).toBe(true);
    expect(UndoPayload.safeParse({}).success).toBe(false);
  });

  it('accepts the new views', () => {
    expect(MailView.safeParse('held').success).toBe(true);
    expect(MailView.safeParse(`view:${newId('vw')}`).success).toBe(true);
    expect(MailView.safeParse('view:nope').success).toBe(false);
    expect(ViewClause.parse({ kind: 'is', value: 'unread' }).negated).toBe(false);
  });

  it('lowercases sender matches and validates domains', () => {
    expect(SenderMatch.parse({ type: 'address', value: 'Alice@Example.TEST' }).value).toBe(
      'alice@example.test',
    );
    expect(SenderMatch.safeParse({ type: 'domain', value: 'Example.com' }).success).toBe(true);
    expect(SenderMatch.safeParse({ type: 'domain', value: 'not a domain' }).success).toBe(false);
  });

  it('describes unsubscribe outcomes', () => {
    expect(
      UnsubscribeResult.parse({
        method: 'browser',
        url: 'https://list.example/u',
        host: 'list.example',
      }).method,
    ).toBe('browser');
  });
});
