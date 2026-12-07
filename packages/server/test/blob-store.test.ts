// SPDX-License-Identifier: AGPL-3.0-only

// The blob store conformance suite against each implementation:
// - the filesystem store, always;
// - the S3-compatible store against an S3 test server (MinIO) when TEST_S3_ENDPOINT is set, with
//   TEST_S3_ACCESS_KEY_ID and TEST_S3_SECRET_ACCESS_KEY (a fresh bucket per run, removed after);
//   once with multi-object deletes and once without (as on GCS's XML API);
// - a live bucket when S3_LIVE_TEST=1, from TEST_S3_LIVE_BUCKET, TEST_S3_LIVE_REGION,
//   TEST_S3_LIVE_ACCESS_KEY_ID, TEST_S3_LIVE_SECRET_ACCESS_KEY and optionally
//   TEST_S3_LIVE_ENDPOINT and TEST_S3_LIVE_FORCE_PATH_STYLE=true. It writes only under a fresh
//   `conformance_test/<random>` prefix and deletes it afterwards.
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  ListMultipartUploadsCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FilesystemBlobStore } from '../src/modules/platform/blob-store.ts';
import { S3BlobStore, isGcsEndpoint } from '../src/modules/platform/s3-blob-store.ts';
import { blobStoreConformance, type ConformanceTarget } from './blob-store-conformance.ts';

const MIN_PART = 5 * 1024 * 1024;

blobStoreConformance(
  'filesystem',
  true,
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'cophrase-conformance-'));
    return {
      store: new FilesystemBlobStore({ root }),
      prefix: 'conformance',
      cleanup: () => rm(root, { recursive: true, force: true }),
    };
  },
  { partSize: MIN_PART, manyObjects: 40 },
);

const testS3 = process.env.TEST_S3_ENDPOINT
  ? {
      endpoint: process.env.TEST_S3_ENDPOINT,
      region: process.env.TEST_S3_REGION ?? 'us-east-1',
      credentials: {
        accessKeyId: process.env.TEST_S3_ACCESS_KEY_ID ?? '',
        secretAccessKey: process.env.TEST_S3_SECRET_ACCESS_KEY ?? '',
      },
    }
  : undefined;

/** Multipart uploads in flight under `prefix`. */
async function pendingUploads(client: S3Client, bucket: string, prefix: string): Promise<number> {
  const result = await client.send(
    new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: `${prefix}/` }),
  );
  return result.Uploads?.length ?? 0;
}

function testServerTarget(batchDelete: boolean): () => Promise<ConformanceTarget> {
  return async () => {
    const settings = testS3!;
    const bucket = `cophrase-test-${randomBytes(6).toString('hex')}`;
    const admin = new S3Client({ ...settings, forcePathStyle: true });
    await admin.send(new CreateBucketCommand({ Bucket: bucket }));
    const store = new S3BlobStore({
      ...settings,
      bucket,
      forcePathStyle: true,
      partSize: MIN_PART,
      listPageSize: 7,
      batchDelete,
    });
    return {
      store,
      prefix: 'conformance',
      pendingUploads: () => pendingUploads(admin, bucket, 'conformance'),
      async cleanup() {
        await store.deletePrefix('conformance');
        await store.sweepTemporary(new Date(Date.now() + 60_000));
        await admin.send(new DeleteBucketCommand({ Bucket: bucket }));
        admin.destroy();
        await store.close();
      },
    };
  };
}

blobStoreConformance('S3 test server', testS3 !== undefined, testServerTarget(true), {
  partSize: MIN_PART,
  manyObjects: 25,
});
blobStoreConformance(
  'S3 test server, single deletes',
  testS3 !== undefined,
  testServerTarget(false),
  { partSize: MIN_PART, manyObjects: 25 },
);

const live = process.env.S3_LIVE_TEST === '1';
blobStoreConformance(
  'live bucket (S3_LIVE_TEST=1)',
  live,
  () => {
    const env = process.env;
    const prefix = `conformance_test/r${randomBytes(6).toString('hex')}`;
    const options = {
      bucket: env.TEST_S3_LIVE_BUCKET!,
      region: env.TEST_S3_LIVE_REGION!,
      ...(env.TEST_S3_LIVE_ENDPOINT ? { endpoint: env.TEST_S3_LIVE_ENDPOINT } : {}),
      forcePathStyle: env.TEST_S3_LIVE_FORCE_PATH_STYLE === 'true',
      credentials: {
        accessKeyId: env.TEST_S3_LIVE_ACCESS_KEY_ID!,
        secretAccessKey: env.TEST_S3_LIVE_SECRET_ACCESS_KEY!,
      },
    };
    const store = new S3BlobStore({ ...options, partSize: MIN_PART, listPageSize: 7 });
    const client = new S3Client({
      ...options,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
    return Promise.resolve({
      store,
      prefix,
      pendingUploads: () => pendingUploads(client, options.bucket, prefix),
      async cleanup() {
        await store.deletePrefix(prefix);
        client.destroy();
        await store.close();
      },
    });
  },
  { partSize: MIN_PART, manyObjects: 20 },
);

describe('S3 store', () => {
  it('knows GCS has no multi-object delete', () => {
    expect(isGcsEndpoint('https://storage.googleapis.com')).toBe(true);
    expect(isGcsEndpoint('https://my-bucket.storage.googleapis.com')).toBe(true);
    expect(isGcsEndpoint('https://acct.r2.cloudflarestorage.com')).toBe(false);
    expect(isGcsEndpoint(undefined)).toBe(false);
  });
});
