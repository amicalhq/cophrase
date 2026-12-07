// SPDX-License-Identifier: AGPL-3.0-only

// Chunked uploads into owned blobs (`POST /v1/uploads`, `PUT /v1/uploads/:id/parts/:n` from 0,
// each exactly `partSize` bytes except the last, `POST /v1/uploads/:id/complete` with the sha256
// checked by the server). Works over HTTP and the desktop MessagePort channel alike.
import {
  CompleteUploadResponse,
  CreateUploadResponse,
  DEFAULT_MAX_MESSAGE_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_BYTES,
  UploadPartResponse,
  type DraftAttachment,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import type { ApiClient } from '../api.ts';
import { isApiClientError } from '../errors.ts';

export type UploadErrorCode =
  /** Over the 25 MB per-file limit. */
  | 'file_too_large'
  /** The message would exceed the mailbox's `maxAttachmentBytes`. */
  | 'message_too_large'
  /** Too many unfinished uploads (200 MB); finish or remove some first. */
  | 'pending_limit'
  | 'aborted'
  | 'failed';

export class UploadError extends Error {
  override readonly name = 'UploadError';
  readonly code: UploadErrorCode;
  constructor(code: UploadErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface UploadInput {
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
}

export interface UploadedBlob extends CompleteUploadResponse {
  filename: string;
}

export interface UploadOptions {
  /** Called with 0–1 as parts complete. */
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** A MIME type the server accepts (`type/subtype`), else a generic one. */
export function safeMimeType(type: string): string {
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(type) &&
    type.length <= 255
    ? type
    : 'application/octet-stream';
}

/** A file name the server accepts: no control characters, at most 255 characters. */
export function safeFilename(name: string, fallback = 'attachment'): string {
  // eslint-disable-next-line no-control-regex
  const clean = name.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (clean || fallback).slice(0, 255);
}

/** Readable size: "820 B", "14 KB", "3.2 MB". */
export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(size < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

/**
 * Checks a file against the per-file limit and what the message already holds; returns the
 * reason it cannot be attached, or null.
 */
export function attachmentLimitError(
  size: number,
  current: readonly Pick<DraftAttachment, 'size'>[],
  maxMessageBytes = DEFAULT_MAX_MESSAGE_ATTACHMENT_BYTES,
): UploadError | null {
  if (size > MAX_ATTACHMENT_BYTES)
    return new UploadError(
      'file_too_large',
      `Files can be up to ${formatBytes(MAX_ATTACHMENT_BYTES)}.`,
    );
  const total = current.reduce((sum, a) => sum + a.size, 0) + size;
  if (total > maxMessageBytes)
    return new UploadError(
      'message_too_large',
      `Attachments can add up to ${formatBytes(maxMessageBytes)} per message.`,
    );
  return null;
}

/** Uploads bytes in parts; resolves with the owned blob. */
export async function uploadBlob(
  api: ApiClient,
  input: UploadInput,
  options: UploadOptions = {},
): Promise<UploadedBlob> {
  const { bytes } = input;
  if (bytes.byteLength === 0) throw new UploadError('failed', 'The file is empty.');
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES)
    throw new UploadError(
      'file_too_large',
      `Files can be up to ${formatBytes(MAX_ATTACHMENT_BYTES)}.`,
    );
  const filename = safeFilename(input.filename);
  const id: Id<'upl'> = newId('upl');
  const check = () => {
    if (options.signal?.aborted) throw new UploadError('aborted', 'Upload cancelled.');
  };
  try {
    const created = await api.request(CreateUploadResponse, 'POST', '/v1/uploads', {
      id,
      filename,
      mimeType: safeMimeType(input.mimeType),
      size: bytes.byteLength,
      sha256: await sha256Hex(bytes),
    });
    options.onProgress?.(0);
    for (let part = 0; part < created.parts; part += 1) {
      check();
      const start = part * created.partSize;
      await api.request(
        UploadPartResponse,
        'PUT',
        `/v1/uploads/${id}/parts/${part}`,
        bytes.slice(start, start + created.partSize),
      );
      options.onProgress?.((part + 1) / (created.parts + 1));
    }
    check();
    const done = await api.request(CompleteUploadResponse, 'POST', `/v1/uploads/${id}/complete`);
    options.onProgress?.(1);
    return { ...done, filename };
  } catch (error) {
    if (error instanceof UploadError) throw error;
    if (isApiClientError(error, 'rate_limited') && error.details?.reason === 'pending_upload_limit')
      throw new UploadError(
        'pending_limit',
        'Too many unfinished uploads. Wait for them to finish or remove some.',
      );
    throw new UploadError(
      'failed',
      error instanceof Error ? `Upload failed: ${error.message}` : 'Upload failed.',
    );
  }
}

/** The attachment entry for an uploaded blob (`inline` images get a Content-ID). */
export function attachmentFor(blob: UploadedBlob, inline: boolean): DraftAttachment {
  const usableInline = inline && blob.inlineImage;
  return {
    blobId: blob.blobId,
    filename: blob.filename,
    mimeType: safeMimeType(blob.mimeType),
    size: blob.size,
    inline: usableInline,
    contentId: usableInline ? `${blob.blobId}@cophrase` : null,
  };
}
