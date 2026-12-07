// SPDX-License-Identifier: AGPL-3.0-only

// A draft adopted from the provider arrives as stored HTML whose inline images are `cid:`
// references. The composer's editor keeps only images it can load, tied to their blob, so before
// the HTML reaches it each `cid:` image becomes the URL of the draft's own inline attachment; the
// editor then reads the blob from that URL and a save writes the `cid:` back.
import type { DraftAttachment } from '@cophrase/contracts';

/** A whole `<img>` tag, quoted attribute values included (they may hold `>`). */
const IMG_TAG = /<img\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
const CID_SRC = /(\ssrc=")cid:([^"]*)"/i;

function decoded(reference: string): string | null {
  try {
    return decodeURIComponent(reference);
  } catch {
    return null;
  }
}

/** `html` with `cid:` images of `attachments` pointing at `blobUrl(blobId)`. */
export function resolveCidImages(
  html: string,
  attachments: readonly DraftAttachment[],
  blobUrl: (blobId: DraftAttachment['blobId']) => string,
): string {
  const blobs = new Map(
    attachments.flatMap((file) =>
      file.inline && file.contentId ? [[file.contentId, file.blobId] as const] : [],
    ),
  );
  if (blobs.size === 0) return html;
  return html.replace(IMG_TAG, (tag) =>
    tag.replace(CID_SRC, (src, before: string, reference: string) => {
      const contentId = decoded(reference);
      const blobId = contentId === null ? undefined : blobs.get(contentId);
      return blobId ? `${before}${blobUrl(blobId)}"` : src;
    }),
  );
}
