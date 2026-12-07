// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { blobServerPath, parseOpenEventTarget } from './channels.ts';

describe('parseOpenEventTarget', () => {
  const series = 'cev_01jbx0000000000000000000a0';

  it('accepts a single, an occurrence of a series (also a moved one) and an all-day occurrence', () => {
    for (const instanceKey of [
      series,
      `${series}:2026-11-05T09:00:00Z`,
      `${series}:2026-11-05T09:00:00.000Z`,
      `${series}:2026-11-05`,
    ]) {
      expect(parseOpenEventTarget({ instanceKey, date: '2026-11-05' })).toEqual({
        instanceKey,
        date: '2026-11-05',
      });
    }
  });

  it('refuses a key that is not an instance key and a date that is not a date', () => {
    for (const instanceKey of [
      'thr_01jbx0000000000000000000a0',
      `${series}:`,
      `${series}:tomorrow`,
      `${series}/../x`,
      `${series}\n`,
      42,
      undefined,
    ]) {
      expect(parseOpenEventTarget({ instanceKey, date: '2026-11-05' })).toBeNull();
    }
    expect(parseOpenEventTarget({ instanceKey: series, date: 'soon' })).toBeNull();
    expect(parseOpenEventTarget(null)).toBeNull();
  });
});

describe('blobServerPath', () => {
  it('maps cophrase URLs to /v1 server paths', () => {
    expect(blobServerPath(new URL('cophrase://demo/blobs/x?size=2'))).toBe(
      '/v1/demo/blobs/x?size=2',
    );
    expect(blobServerPath(new URL('cophrase://session'))).toBe('/v1/session');
  });
});
