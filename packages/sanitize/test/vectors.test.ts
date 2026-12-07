// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { buildCorpus } from './corpus.ts';
import { blockOptions, sanitizer } from './fixtures.ts';
import { audit } from './oracle.ts';
import { VECTORS } from './vectors.ts';

const run = (html: string) => sanitizer.sanitize(html, blockOptions).html;
const newsletter = buildCorpus().find((e) => e.kind === 'newsletter')!.html;
const embed = (vector: string) => newsletter.replace('</body>', `${vector}</body>`);

describe('XSS vectors', () => {
  it('has the full vector set', () => {
    expect(VECTORS).toHaveLength(79);
  });

  describe.each(VECTORS)('$group / $id', (vector) => {
    const payload = vector.html.replaceAll('__X__', 'parent.__hit()');

    it('alone leaves nothing executable, navigating or remote', () => {
      expect(audit(run(payload))).toEqual([]);
    });

    it('embedded in an email', () => {
      expect(audit(run(embed(payload)))).toEqual([]);
    });

    it('sanitized twice', () => {
      expect(audit(run(run(payload)))).toEqual([]);
    });
  });
});

describe('XSS in the allow-images mode', () => {
  // Remote https images are intended there, so only exec/dangerous findings count.
  it.each(VECTORS)('$id', (vector) => {
    const out = sanitizer.sanitize(vector.html.replaceAll('__X__', 'parent.__hit()'), {
      ...blockOptions,
      remoteImages: 'allow',
    }).html;
    expect(audit(out).filter((f) => f.severity !== 'leak')).toEqual([]);
  });
});
