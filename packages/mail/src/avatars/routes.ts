// SPDX-License-Identifier: AGPL-3.0-only

// Avatar routes. Both are blob routes (reachable through the desktop `cophrase://` proxy), always
// served as images: a fixed raster type, `nosniff`, and a sandboxing CSP.
//
// - `GET /v1/mail/avatars/image/:id`: a private photo (own account, provider contact) of the
//   caller's own map; every other id answers 404, in this workspace and any other. The id names
//   the bytes (`<entry id>.<hash prefix>`), so responses are immutable.
// - `GET /v1/mail/avatars/:email`: for composer chips only (a committed recipient not in the
//   map). Answers with image bytes from the map, else resolves the address once from the
//   provider photo index or Gravatar through the lookup service (never a domain); public bytes
//   come from the lookup service's `image`. With `accountPhotos` and `gravatar` off it
//   answers 404 without any lookup.
import { ServerError, type ModuleApi, type RequestContext } from '@cophrase/server';
import { organizationScope, writeBatch } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import type { FastifyReply } from 'fastify';
import { and, count, eq } from 'drizzle-orm';
import { ChangeBuffer } from '../change-buffer.ts';
import type { ComposeDeps } from '../compose.ts';
import { avatarAddresses, type AvatarSwitch } from '../schema.ts';
import { RateLimiter } from '../unsubscribe/command.ts';
import { readUserSetting } from '../views.ts';
import { addressKey } from './ingest.ts';
import { AVATAR_JOB_LIMITS } from './job.ts';
import { serverAvatarLimiter } from './limiter.ts';
import {
  AVATARS_ACTOR,
  avatarRowByKey,
  isVisible,
  parsePersonImageId,
  switchesOf,
  type AvatarRow,
} from './map.ts';
import {
  effectiveSwitches,
  resolveEntry,
  stagePhoto,
  writeResolution,
  type AvatarDeps,
} from './resolve.ts';

export const AVATAR_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/** The local public image route (servers without a separate public image host). */
export const LOCAL_PUBLIC_AVATAR_PATH = '/v1/public/avatars/i/';

/** Where public avatar images load from (`AvatarsCapability.publicImageBase`). */
export function publicImageBase(deps: Pick<ComposeDeps, 'options'>): string {
  const options = deps.options;
  return (
    options.avatars?.public?.publicImageBase ??
    (options.blobUrl ? options.blobUrl(LOCAL_PUBLIC_AVATAR_PATH) : LOCAL_PUBLIC_AVATAR_PATH)
  );
}

const IMMUTABLE = 'private, max-age=31536000, immutable';
const RASTER = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export function registerAvatarRoutes(api: ModuleApi, deps: ComposeDeps): void {
  const { fastify, db } = api;
  const options = deps.options;
  const limiter = new RateLimiter(options.avatars?.perUserPerMinute ?? 60, 60_000, deps.now);
  const avatarDeps = (): AvatarDeps => {
    const engine = options.sync?.engine;
    const adapters =
      options.avatars?.adapters ??
      (engine ? (database, mailbox) => engine.adapterFor(database, mailbox) : null);
    return {
      db,
      now: deps.now,
      adapters,
      blobs: options.blobs ?? null,
      lookup: options.avatars?.public ?? null,
      limiter: options.avatars?.limiter ?? serverAvatarLimiter,
    };
  };

  /** The private photo of an entry, or null. */
  async function personImage(ctx: RequestContext, row: AvatarRow) {
    if (!options.blobs || !row.blobId || row.kind !== 'person') return null;
    const opened = await options.blobs.open(db, ctx.organizationId, row.blobId);
    if (!opened || !RASTER.has(opened.blob.mimeType)) {
      opened?.body.destroy();
      return null;
    }
    return {
      contentType: opened.blob.mimeType,
      body: opened.body,
      length: opened.blob.size,
      cacheControl: IMMUTABLE,
      disposition: { type: 'inline' as const },
      contentSecurityPolicy: AVATAR_CSP,
    };
  }

  /** A public picture's bytes from the lookup service (`image`), or null. */
  async function publicImage(row: AvatarRow) {
    const service = options.avatars?.public;
    if (!service?.image || !row.imageSha256) return null;
    const image = await service.image(row.imageSha256).catch(() => null);
    if (!image || !RASTER.has(image.mimeType)) return null;
    return {
      contentType: image.mimeType,
      body: Buffer.from(image.bytes),
      length: image.bytes.byteLength,
    };
  }

  api.blob(
    '/v1/mail/avatars/image/:id',
    async (ctx, request) => {
      const parsed = parsePersonImageId((request.params as { id?: string }).id ?? '');
      if (!parsed) return null;
      const { avatars } = await readUserSetting(db, ctx, 'privacy');
      if (!avatars.accountPhotos) return null;
      // Only the caller's own entry, in the caller's workspace.
      const [row] = await db
        .select()
        .from(avatarAddresses)
        .where(
          organizationScope(ctx.organizationId).where(
            avatarAddresses,
            and(
              eq(avatarAddresses.id, parsed.id),
              eq(avatarAddresses.userId, ctx.userId),
              eq(avatarAddresses.visible, true),
            ),
          ),
        );
      if (!row || !row.imageSha256?.startsWith(parsed.hash)) return null;
      return personImage(ctx, row);
    },
    { summary: 'A private avatar photo of the caller’s map' },
  );

  /** Serves a found entry whose switch is on now (current settings, not the stored flag). */
  async function serve(
    reply: FastifyReply,
    ctx: RequestContext,
    row: AvatarRow | null,
    switches: readonly AvatarSwitch[],
  ) {
    if (!row || !isVisible(row, switches)) throw new ServerError('not_found', 'No avatar');
    const image = row.kind === 'public' ? await publicImage(row) : await personImage(ctx, row);
    if (!image) throw new ServerError('not_found', 'No avatar');
    reply.header('content-type', image.contentType);
    reply.header('content-length', image.length);
    reply.header('cache-control', 'private, max-age=86400');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('content-security-policy', AVATAR_CSP);
    reply.header('content-disposition', 'inline');
    return reply.send(image.body);
  }

  fastify.get(
    '/v1/mail/avatars/:email',
    // `blob`: reachable with the blob-only header the desktop proxy sends.
    { config: { apiScope: 'read', summary: 'A recipient’s avatar (composer chips)', blob: true } },
    async (request, reply) => {
      const ctx = api.context(request);
      const key = addressKey((request.params as { email?: string }).email);
      if (!key) throw new ServerError('not_found', 'No avatar');
      const { avatars } = await readUserSetting(db, ctx, 'privacy');
      const resolver = avatarDeps();
      // Person pictures only: logos never show without a message.
      const switches = effectiveSwitches(resolver, switchesOf(avatars)).filter(
        (s) => s !== 'brand',
      );
      if (switches.length === 0) throw new ServerError('not_found', 'No avatar');
      const owner = {
        organizationId: ctx.organizationId,
        userId: ctx.userId,
        upstream: avatars.upstream,
      };
      const known = await avatarRowByKey(db, owner, key);
      if (known) return serve(reply, ctx, known, switches);
      if (!limiter.take(`${ctx.organizationId}:${ctx.userId}`)) {
        throw new ServerError('not_found', 'No avatar');
      }
      // The map's size cap holds for chip entries too.
      const [{ entries } = { entries: 0 }] = await db
        .select({ entries: count() })
        .from(avatarAddresses)
        .where(
          organizationScope(ctx.organizationId).where(
            avatarAddresses,
            eq(avatarAddresses.userId, ctx.userId),
          ),
        );
      if (entries >= AVATAR_JOB_LIMITS.entriesPerUser) {
        throw new ServerError('not_found', 'No avatar');
      }
      // A new map entry, resolved now (the job keeps it fresh from here on).
      const id = newId('ava');
      await db
        .insert(avatarAddresses)
        .values(
          organizationScope(ctx.organizationId).values({
            id,
            userId: ctx.userId,
            key,
            lastSeenAt: new Date(deps.now()),
          }),
        )
        .onConflictDoNothing();
      const row = await avatarRowByKey(db, owner, key);
      if (!row) throw new ServerError('not_found', 'No avatar');
      if (row.id !== id) return serve(reply, ctx, row, switches);
      const resolution = await resolveEntry(resolver, owner, row, switches);
      const staged =
        resolution.status === 'found' && resolution.kind === 'person' && resolver.blobs
          ? await stagePhoto(resolver.blobs, owner, resolution.photo)
          : null;
      const written = await writeBatch(
        db,
        async (tx) => {
          const changes = new ChangeBuffer(ctx.organizationId, AVATARS_ACTOR);
          const result = await writeResolution(tx, changes, resolver, owner, row.id, resolution, {
            staged,
            // Visibility follows every switch the user has on.
            switches: effectiveSwitches(resolver, switchesOf(avatars)),
          });
          await changes.flush(tx);
          return result;
        },
        { label: 'mail.avatars.chip' },
      );
      return serve(reply, ctx, written, switches);
    },
  );
}
