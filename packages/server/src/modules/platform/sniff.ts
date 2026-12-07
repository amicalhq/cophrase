// SPDX-License-Identifier: AGPL-3.0-only

// Content sniffing for owned blobs. Only four raster formats count as images we show inline
// (PNG, JPEG, GIF, WebP, by their leading bytes); SVG and anything else is a plain file, served
// download-only.

export const INLINE_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export type InlineImageType = (typeof INLINE_IMAGE_TYPES)[number];

/** Leading bytes `sniffImage` needs. */
export const SNIFF_BYTES = 12;

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
const GIF87 = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61];
const GIF89 = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];
const RIFF = [0x52, 0x49, 0x46, 0x46];
const WEBP = [0x57, 0x45, 0x42, 0x50];

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((value, i) => bytes[offset + i] === value);
}

/** The inline image type of `head` (the file's first bytes), or null. */
export function sniffImage(head: Uint8Array): InlineImageType | null {
  if (startsWith(head, PNG)) return 'image/png';
  if (startsWith(head, JPEG)) return 'image/jpeg';
  if (startsWith(head, GIF87) || startsWith(head, GIF89)) return 'image/gif';
  if (startsWith(head, RIFF) && startsWith(head, WEBP, 8)) return 'image/webp';
  return null;
}

export function isInlineImageType(mimeType: string): mimeType is InlineImageType {
  return (INLINE_IMAGE_TYPES as readonly string[]).includes(mimeType);
}

const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

/**
 * The type recorded for a blob: the sniffed image type, else the declared type. A declared
 * `image/*` that does not sniff as one of the inline formats (SVG, or a mislabelled file) is
 * recorded as `application/octet-stream`, so nothing later treats it as an image.
 */
export function recordedMimeType(sniffed: InlineImageType | null, declared: string): string {
  if (sniffed) return sniffed;
  const type = declared.trim().toLowerCase();
  if (!MIME_TYPE.test(type) || type.length > 255) return 'application/octet-stream';
  if (type.startsWith('image/')) return 'application/octet-stream';
  return type;
}
