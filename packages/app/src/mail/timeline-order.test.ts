// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { orderTimeline } from './timeline-order.ts';

describe('timeline order', () => {
  const message = (id: string, at: string) => ({ id, internalDate: at });
  const extra = (key: string, at: string) => ({ key, at, node: key });
  const keys = (items: ReturnType<typeof orderTimeline>['before']) =>
    items.map((item) => (item.kind === 'message' ? item.message.id : item.extra.key));

  it('places entries between messages by time', () => {
    const order = orderTimeline(
      [message('m1', '2026-11-10T09:00:00Z'), message('m2', '2026-11-10T11:00:00Z')],
      [extra('c1', '2026-11-10T10:00:00Z'), extra('e1', '2026-11-10T11:00:00Z')],
      true,
    );
    expect(keys(order.before)).toEqual(['m1', 'c1', 'm2', 'e1']);
    expect(order.hidden).toBe(0);
  });

  it('folds the middle of long threads, entries included', () => {
    const messages = [1, 2, 3, 4, 5, 6].map((n) => message(`m${n}`, `2026-11-10T0${n}:00:00Z`));
    const order = orderTimeline(
      messages,
      [
        extra('early', '2026-11-10T01:30:00Z'),
        extra('mid', '2026-11-10T03:30:00Z'),
        extra('late', '2026-11-10T06:30:00Z'),
      ],
      true,
    );
    expect(keys(order.before)).toEqual(['m1']);
    expect(order.hidden).toBe(3);
    expect(keys(order.after)).toEqual(['m5', 'm6', 'late']);
    expect(orderTimeline(messages, [], false).hidden).toBe(0);
  });
});
