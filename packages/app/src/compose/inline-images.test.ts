// SPDX-License-Identifier: AGPL-3.0-only

// A provider draft's inline image from the stored HTML to a save: the composer's editor keeps
// only local images, so a `cid:` image must reach it as its attachment's blob, and the attachment
// and its `cid:` reference must come back out.
import { resolveCidImages } from '@cophrase/client';
import type { DraftAttachment } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { blobIdOf, docImageBlobIds, serializeComposerDoc } from '@cophrase/ui';
import { describe, expect, it } from 'vitest';

const BLOB = 'blb_00000000000000000000000001' as Id<'blb'>;
const logo: DraftAttachment = {
  blobId: BLOB,
  filename: 'logo.png',
  mimeType: 'image/png',
  size: 10,
  inline: true,
  contentId: 'logo@example.test',
};

describe('a draft’s cid image', () => {
  it('gets a local source naming its blob, and saves as cid: with the attachment kept', () => {
    const html = resolveCidImages(
      '<img src="cid:logo@example.test">',
      [logo],
      (blobId) => `cophrase://blobs/${blobId}`,
    );
    const src = /src="([^"]+)"/.exec(html)![1]!;
    // What the editor's image rule reads from the tag.
    const blobId = blobIdOf(src);
    expect(blobId).toBe(BLOB);

    const doc = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'image', attrs: { src, blobId } }] }],
    };
    // What the composer's change handler keeps.
    expect(docImageBlobIds(doc)).toEqual([BLOB]);
    // What `serializeBody` writes.
    const saved = serializeComposerDoc(doc, {
      contentIds: new Set(['logo@example.test']),
      imageSrc: () => 'cid:logo@example.test',
    });
    expect(saved.html).toContain('src="cid:logo@example.test"');
  });
});
