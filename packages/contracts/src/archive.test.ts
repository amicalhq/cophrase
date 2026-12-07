// SPDX-License-Identifier: Apache-2.0

import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { ArchiveManifest, ExportJobStatus, TransferMailboxPasswordPayload } from './index.ts';

const manifest = {
  formatVersion: 1,
  createdAt: '2026-11-10T10:00:00Z',
  source: { deployment: 'embedded', apiVersion: 1, host: null },
  userId: newId('usr'),
  organizationId: newId('org'),
  entities: [
    {
      entity: 'label',
      module: 'mail',
      version: 1,
      path: 'entities/label.jsonl',
      count: 3,
      sha256: 'a'.repeat(64),
      size: 120,
    },
  ],
  blobs: [],
  mailboxes: [],
};

describe('archive', () => {
  it('parses a manifest, defaulting what was left out', () => {
    const parsed = ArchiveManifest.parse(manifest);
    expect(parsed.entities[0]?.entity).toBe('label');
    expect(parsed.excluded).toEqual([]);
  });

  it('refuses unknown format versions and entity paths', () => {
    expect(ArchiveManifest.safeParse({ ...manifest, formatVersion: 2 }).success).toBe(false);
    expect(
      ArchiveManifest.safeParse({
        ...manifest,
        entities: [{ ...manifest.entities[0], path: '../label.jsonl' }],
      }).success,
    ).toBe(false);
  });

  it('parses an export status with its manifest', () => {
    const status = ExportJobStatus.parse({
      exportId: 'export_0123456789abcdef',
      state: 'done',
      manifest,
      modulesDone: ['mail'],
      errorCode: null,
      startedAt: '2026-11-10T10:00:00Z',
      finishedAt: '2026-11-10T10:00:01Z',
      expiresAt: '2026-11-11T10:00:00Z',
    });
    expect(status.manifest?.userId).toBe(manifest.userId);
  });

  it('keeps secrets to their own payloads', () => {
    expect(
      TransferMailboxPasswordPayload.safeParse({ mailboxId: newId('mbx'), password: '' }).success,
    ).toBe(false);
  });
});
