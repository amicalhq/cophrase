// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { rendererPolicy } from './csp.ts';

function directives(policy: string): Map<string, string[]> {
  return new Map(
    policy.split(';').map((part) => {
      const [name = '', ...values] = part.trim().split(/\s+/);
      return [name, values];
    }),
  );
}

describe('rendererPolicy', () => {
  const production = directives(rendererPolicy({ dev: false, scriptHash: "'sha256-abc'" }));

  it('allows only the hashed inline script in production', () => {
    expect(production.get('script-src')).toEqual(["'self'", "'sha256-abc'"]);
    expect(production.get('connect-src')).toEqual(["'self'", 'cophrase:']);
  });

  it('lets email frames load blob routes and, on request, remote images', () => {
    expect(production.get('img-src')).toEqual(
      expect.arrayContaining(['cophrase:', 'data:', 'https:']),
    );
  });

  it('frames no URLs (srcdoc email frames are not fetched)', () => {
    expect(production.get('frame-src')).toEqual(["'none'"]);
  });

  it('never allows plugins, base changes or form posts', () => {
    expect(production.get('object-src')).toEqual(["'none'"]);
    expect(production.get('base-uri')).toEqual(["'none'"]);
    expect(production.get('form-action')).toEqual(["'none'"]);
  });
});
