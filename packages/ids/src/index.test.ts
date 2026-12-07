// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { idPrefix, idSchema, idTimestamp, isId, newId, type Id } from './index.ts';

declare module './index.ts' {
  interface ExtraIdPrefixes {
    widget: 'wdg';
  }
}

describe('ids', () => {
  it('creates prefixed, time-ordered IDs', () => {
    const a = newId('org');
    const b = newId('org');
    expect(a).toMatch(/^org_[0-9a-z]{26}$/);
    expect(a < b).toBe(true);
    expect(Math.abs(idTimestamp(a).getTime() - Date.now())).toBeLessThan(5000);
  });

  it('checks prefixes', () => {
    const id = newId('cmd');
    expect(isId(id, 'cmd')).toBe(true);
    expect(isId(id, 'org')).toBe(false);
    expect(isId('cmd_not-valid', 'cmd')).toBe(false);
    expect(idPrefix(id)).toBe('cmd');
    expect(idPrefix('zzz_01jc8x9w4qf3t7r2m5k6n8p0vd')).toBeUndefined();
  });

  it('knows the AI prefixes', () => {
    for (const prefix of [
      'aip',
      'skl',
      'rul',
      'run',
      'aiu',
      'prp',
      'brf',
      'amr',
      'emd',
      'awh',
      'aws',
    ] as const) {
      expect(idPrefix(newId(prefix))).toBe(prefix);
    }
  });

  it('takes prefixes other packages add in types; idPrefix names only built-in ones', () => {
    const id: Id<'wdg'> = newId('wdg');
    expect(isId(id, 'wdg')).toBe(true);
    expect(isId(id, 'msg')).toBe(false);
    expect(idSchema('wdg').safeParse(id).success).toBe(true);
    expect(idPrefix(id)).toBeUndefined();
  });

  it('validates with zod', () => {
    const schema = idSchema('usr');
    expect(schema.safeParse(newId('usr')).success).toBe(true);
    expect(schema.safeParse(newId('org')).success).toBe(false);
  });
});
