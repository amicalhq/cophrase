// SPDX-License-Identifier: AGPL-3.0-only

import type { DraftAttachment } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { resolveCidImages } from './inline-images.ts';

const LOGO = 'blb_00000000000000000000000001' as Id<'blb'>;
const REPORT = 'blb_00000000000000000000000002' as Id<'blb'>;

const logo: DraftAttachment = {
  blobId: LOGO,
  filename: 'logo.png',
  mimeType: 'image/png',
  size: 10,
  inline: true,
  contentId: 'logo@example.test',
};
const report: DraftAttachment = {
  blobId: REPORT,
  filename: 'report.pdf',
  mimeType: 'application/pdf',
  size: 10,
  inline: false,
  contentId: null,
};
const url = (blobId: string) => `cophrase://blobs/${blobId}`;
const resolve = (html: string, list: DraftAttachment[] = [logo, report]) =>
  resolveCidImages(html, list, url);

describe('resolveCidImages', () => {
  it('points a cid image at its attachment’s blob', () => {
    expect(resolve('<p>Hi</p><img src="cid:logo@example.test" alt="Logo">')).toBe(
      `<p>Hi</p><img src="${url(LOGO)}" alt="Logo">`,
    );
  });

  it('matches an encoded Content-ID, wherever src sits in the tag', () => {
    expect(resolve('<img alt="a > b" width="1" src="cid:logo%40example.test">')).toBe(
      `<img alt="a > b" width="1" src="${url(LOGO)}">`,
    );
  });

  it('resolves every use of an image', () => {
    expect(resolve('<img src="cid:logo@example.test"><img src="cid:logo@example.test">')).toBe(
      `<img src="${url(LOGO)}"><img src="${url(LOGO)}">`,
    );
  });

  it('leaves what is not a draft’s inline image alone', () => {
    const untouched = [
      '<img src="cid:unknown@example.test">',
      '<img src="https://example.test/a.png">',
      '<img src="cid:%E0%A4%A">',
      '<p>src="cid:logo@example.test"</p>',
      '<a href="cid:logo@example.test">logo</a>',
      '<img alt=" src=&quot;cid:logo@example.test&quot;">',
    ];
    for (const html of untouched) expect(resolve(html)).toBe(html);
  });

  it('never uses a file that is not inline', () => {
    const html = '<img src="cid:report@example.test">';
    expect(resolve(html, [{ ...report, contentId: 'report@example.test' }])).toBe(html);
  });
});
