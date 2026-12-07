// SPDX-License-Identifier: AGPL-3.0-only

// The options' controls and diagnostics join the built-in ones without replacing them.
import { describe, expect, it } from 'vitest';
import { withBuiltIns } from './options.ts';

describe('withBuiltIns', () => {
  it('adds the options’ names and keeps the built-in ones', () => {
    const builtIn = { pause: () => ({ paused: true }), status: () => ({ paused: false }) };
    const sample = { pause: () => 'replaced', 'sample.count': () => 3 };
    const handlers = withBuiltIns(sample, builtIn);
    expect(Object.keys(handlers).sort()).toEqual(['pause', 'sample.count', 'status']);
    expect(handlers.pause!(undefined as never)).toEqual({ paused: true });
    expect(handlers['sample.count']!(undefined as never)).toBe(3);
  });

  it('is the built-in set when the options add nothing', () => {
    const builtIn = { status: () => ({ paused: false }) };
    expect(withBuiltIns(undefined, builtIn)).toEqual(builtIn);
  });
});
