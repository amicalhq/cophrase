// SPDX-License-Identifier: AGPL-3.0-only

// The `mail` server module: schema and migrations, feed entities, read endpoints, search,
// blob routes and the mailbox preference command. Provider work (linking, sync, fetching) is
// injected through MailModuleOptions so this module never talks to a provider itself.
import { organizationScope, trustedScope, writeBatch } from '@cophrase/db';
import type {
  BodyPrefetchResponse,
  MessageBody,
  ThreadCountResponse,
  ThreadPositionResponse,
} from '@cophrase/contracts';
import {
  BODY_PREFETCH_MAX_BYTES,
  BODY_PREFETCH_MAX_MS,
  BodyPrefetchRequest,
  MessageBodyQuery,
  SearchQuery,
  ThreadListQuery,
  ThreadRankQuery,
  type ThreadRankResponse,
} from '@cophrase/contracts';
import { idSchema, isId, type Id } from '@cophrase/ids';
import { ProviderError, type ProviderAttachment } from '@cophrase/mail-providers';
import {
  ServerError,
  badRequestFromZod,
  defineModule,
  type BlobResult,
  type ModuleApi,
  type RequestContext,
  type ServerModule,
} from '@cophrase/server';
import type { Database, LocalTableRef, Transaction } from '@cophrase/db';
import { moveHomeData } from './views/home.ts';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { accessibleMailboxes, mailboxScopes } from './access.ts';
import { mailBlobReadable, mailBlobReferences } from './blob-references.ts';
import { ChangeBuffer } from './change-buffer.ts';
import { BodyCache } from './body-cache.ts';
import { isEnvelopeCipher } from './broker/secrets.ts';
import { RESEAL_SECRETS_JOB, resealSecretsJob } from './broker/secrets-sweep.ts';
import { createMailCommands } from './commands.ts';
import {
  composeCapabilities,
  composeCommands,
  registerComposeRoutes,
  type ComposeDeps,
} from './compose.ts';
import { decodeCursor } from './cursor.ts';
import { mailEntities } from './entities.ts';
import { MAIL_EVENT_TYPES } from './hooks.ts';
import { setAppLabels } from './labels/app-labels.ts';
import { labelCommands } from './labels/commands.ts';
import { relinkAllAppLabels } from './labels/relink.ts';
import { hidePrivateAppLabels } from './labels/visibility.ts';
import { linkingCommands } from './linking/commands.ts';
import { mailArchiveLifecycle } from './lifecycle/index.ts';
import { transferPasswordCommand } from './lifecycle/secrets.ts';
import { mailLinkingCapability } from './linking/own-clients.ts';
import { registerLinkingRoutes } from './linking/routes.ts';
import type { MailModuleOptions } from './options.ts';
import { discoverInlineParts } from './inline-parts.ts';
import { mailLifecycle } from './lifecycle.ts';
import { ImageProxy } from './image-proxy/proxy.ts';
import { registerImageProxyRoute } from './image-proxy/routes.ts';
import { registerPushRoutes } from './push/routes.ts';
import { messageBody } from './quote/load.ts';
import { readableMessage, listThreads, threadAnchor, threadDetail } from './read.ts';
import { upsertBodies } from './repository.ts';
import { attachments, mailboxes, messageBodies, messages } from './schema.ts';
import { configureReceiverTrust, fromAuthenticated, trustFor } from './auth-results.ts';
import { searchThreads } from './search/search.ts';
import { recomputeThreads } from './threads.ts';
import { senderCommands } from './senders/commands.ts';
import { senderDecisions } from './senders/resolve.ts';
import { unsubscribeCommand } from './unsubscribe/command.ts';
import { countView, positionInView, rankInView, resolveScope } from './views.ts';

export const MAIL_MODULE_ID = 'mail';

/** `GET /v1/mail/threads/count` response. */
export type ThreadCountResult = z.infer<typeof ThreadCountResponse>;
/** `GET /v1/mail/threads/position` response. */
export type ThreadPositionResult = z.infer<typeof ThreadPositionResponse>;
export const MAIL_SCHEMA = 'mail';

/** The `subject` of `mail.received` and `mail.sent` domain events. */
const MailEventSubject = z.object({
  messageId: idSchema('msg'),
  threadId: idSchema('thr').nullable(),
});

/** A list's scope (view, mailboxId or mailboxIds, inline query), as the list and rank take it. */
const ViewQuery = ThreadRankQuery.omit({ sortKey: true });
const PositionQuery = ViewQuery.extend({ threadId: idSchema('thr') });

function parse<S extends z.ZodType>(schema: S, value: unknown, message: string): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw badRequestFromZod(result.error, message);
  return result.data;
}

function param<P extends 'thr' | 'msg' | 'att'>(request: { params: unknown }, prefix: P): Id<P> {
  const { id } = request.params as { id?: string };
  if (!isId(id, prefix)) throw new ServerError('not_found', 'Not found');
  return id;
}

/** Image types served inline as themselves; everything else is an opaque download. */
const INLINE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

function servedType(mimeType: string): string {
  const base = mimeType.split(';')[0]!.trim().toLowerCase();
  return INLINE_TYPES.has(base) ? base : 'application/octet-stream';
}

function normalizeCid(value: string): string {
  return value.trim().replace(/^<|>$/g, '');
}

/**
 * Local-only mail tables (the embedded backup), in restore order; everything else re-syncs from
 * providers. App labels (not provider labels) and their assignments by provider identity, which
 * re-link to the re-synced messages (src/labels/relink.ts).
 */
const LOCAL_TABLES: readonly LocalTableRef[] = [
  'mail.mailboxes',
  'mail.mailbox_preferences',
  'mail.send_as_aliases',
  'mail.signatures',
  'mail.templates',
  'mail.drafts',
  'mail.draft_attachments',
  { schema: 'mail', name: 'labels', where: "source = 'app'" },
  'mail.label_mirrors',
  'mail.app_label_assignments',
];

export function createMailModule(moduleOptions: MailModuleOptions = {}): ServerModule {
  const sync = moduleOptions.sync;
  const envelope = moduleOptions.linking?.broker.cipher;
  const options: MailModuleOptions = {
    ...(sync
      ? {
          fetchBody: sync.fetchBody,
          fetchAttachments: sync.fetchAttachments,
          fetchBlob: sync.fetchBlob,
          providerSearch: sync.providerSearch,
          fetchHeaders: sync.fetchHeaders,
        }
      : {}),
    ...moduleOptions,
  };
  // One trust configuration for every path (src/auth-results.ts).
  configureReceiverTrust(moduleOptions.unsubscribe?.trust);
  if (sync && options.linking) {
    // A re-link replaces credentials: the engine drops adapters built on the old ones.
    const linking = options.linking;
    options.linking = {
      ...linking,
      onCredentialsChanged: async (mailboxId) => {
        await sync.engine.dropAdapter(mailboxId);
        await linking.onCredentialsChanged?.(mailboxId);
      },
    };
  }
  const policyVersion = options.sanitizePolicyVersion ?? 1;
  const resolveOptions = options.now ? { now: options.now } : {};
  const blobUrl = options.blobUrl ?? ((path: string) => path);
  const bodies = new BodyCache(options.bodyCache);
  // Its cache is its own (never the attachment cache): it deletes blobs as entries expire.
  const imageProxy = options.imageProxy ? new ImageProxy(options.imageProxy) : null;
  let database: Database | undefined;
  // View writes into the home from another workspace's request: the home's clients hear of it.
  let publish: ((organizationId: Id<'org'>, seq: string) => void) | undefined;
  /** Message id → whether its From is authenticated (raw headers fetched once). */
  const authenticated = new Map<string, boolean>();
  async function authenticatedFrom(message: typeof messages.$inferSelect): Promise<boolean> {
    // Judged at arrival; older messages are judged once from their raw headers.
    if (message.fromAuthenticated !== null) return message.fromAuthenticated;
    const known = authenticated.get(message.id);
    if (known !== undefined) return known;
    const [mailbox] = await database!
      .select({ provider: mailboxes.provider, providerConfig: mailboxes.providerConfig })
      .from(mailboxes)
      .where(
        organizationScope(trustedScope(message.organizationId)).where(
          mailboxes,
          eq(mailboxes.id, message.mailboxId),
        ),
      );
    const headers =
      mailbox && options.fetchHeaders
        ? await options
            .fetchHeaders({
              mailboxId: message.mailboxId,
              organizationId: message.organizationId,
              messageId: message.id,
              providerMessageId: message.providerMessageId,
            })
            .catch(() => null)
        : null;
    const result =
      !!mailbox && fromAuthenticated(headers, message.addresses.from?.email, trustFor(mailbox));
    if (authenticated.size >= 1000) authenticated.clear();
    if (headers) {
      authenticated.set(message.id, result);
      await persistAuthentication(message, result).catch(() => {});
    }
    return result;
  }
  /**
   * Stores a judgement made from raw headers (a message synced before judgements were stored),
   * and recomputes its thread, whose `lastSenderAuthenticated` may follow.
   */
  async function persistAuthentication(
    message: typeof messages.$inferSelect,
    result: boolean,
  ): Promise<void> {
    const scope = trustedScope(message.organizationId);
    await writeBatch(
      database!,
      async (tx) => {
        const [updated] = await tx
          .update(messages)
          .set({
            fromAuthenticated: result,
            revision: sql`${messages.revision} + 1`,
            updatedAt: sql`now()`,
          })
          .where(
            organizationScope(scope).where(
              messages,
              eq(messages.id, message.id),
              sql`${messages.fromAuthenticated} is null`,
            ),
          )
          .returning({ threadId: messages.threadId });
        if (!updated?.threadId) return;
        const buffer = new ChangeBuffer(scope);
        await recomputeThreads(tx, buffer, [updated.threadId]);
        await buffer.flush(tx);
      },
      { label: 'mail.from_authenticated' },
    );
  }
  const unsubscribe = unsubscribeCommand({
    db: () => {
      if (!database) throw new Error('The mail module is not attached to a database');
      return database;
    },
    ...(options.fetchHeaders ? { fetchHeaders: options.fetchHeaders } : {}),
    ...(options.unsubscribe ? { options: options.unsubscribe } : {}),
  });

  async function serveAttachment(
    api: ModuleApi,
    ctx: RequestContext,
    row: typeof attachments.$inferSelect,
  ): Promise<BlobResult | null> {
    const message = await readableMessage(ctx, api.db, row.messageId);
    const cache = options.blobCache;
    const served = {
      contentType: servedType(row.mimeType),
      cacheControl: 'private, max-age=86400',
      disposition: { type: row.inline ? 'inline' : 'attachment', filename: row.filename },
    } as const;
    /** The bytes from the provider, cached and recorded under their hash; null when gone. */
    const fetchFromProvider = async (): Promise<{
      data: Uint8Array;
      key: string | null;
    } | null> => {
      if (!options.fetchBlob) return null;
      const attachment: ProviderAttachment = {
        providerRef: row.providerRef,
        filename: row.filename,
        mimeType: row.mimeType,
        size: row.size,
        contentId: row.contentId,
        inline: row.inline,
      };
      const data = await options.fetchBlob({
        mailboxId: message.mailboxId,
        organizationId: message.organizationId,
        messageId: message.id,
        providerMessageId: message.providerMessageId,
        attachmentId: row.id,
        attachment,
      });
      if (!data) return null;
      if (!cache) return { data, key: null };
      const key = await cache.put(data);
      if (key !== row.blobCacheKey) {
        await api.db
          .update(attachments)
          .set({ blobCacheKey: key })
          .where(organizationScope(ctx).where(attachments, eq(attachments.id, row.id)));
      }
      return { data, key };
    };
    // Cached: the content hash is the validator, and only the bytes sent are read (none for
    // HEAD), so a resumed or streamed download never loads or hashes the whole file.
    if (cache?.entry && row.blobCacheKey) {
      const cachedKey = row.blobCacheKey;
      const entry = await cache.entry(cachedKey);
      if (entry) {
        return {
          ...served,
          length: entry.size,
          etag: `"${cachedKey}"`,
          openRange: async (start, end) => {
            const opened = await entry.open(start, end);
            if (opened) return opened;
            // Evicted since it was looked up: the provider again, the same bytes or nothing.
            const fetched = await fetchFromProvider();
            if (!fetched || fetched.key !== cachedKey) return null;
            return Readable.from([Buffer.from(fetched.data).subarray(start, end + 1)]);
          },
        };
      }
    }
    let data: Uint8Array | null = null;
    let key: string | null = null;
    if (cache && row.blobCacheKey && !cache.entry) {
      data = await cache.get(row.blobCacheKey);
      if (data) key = row.blobCacheKey;
    }
    if (!data) {
      const fetched = await fetchFromProvider();
      if (fetched) ({ data, key } = fetched);
    }
    if (!data) return null;
    return {
      ...served,
      body: data,
      length: data.byteLength,
      ...(key ? { etag: `"${key}"` } : {}),
    };
  }

  const compose: ComposeDeps = {
    options,
    imageProxy,
    now: () => (options.now ? options.now().getTime() : Date.now()),
    db: () => {
      if (!database) throw new Error('The mail module is not attached to a database');
      return database;
    },
  };

  return defineModule({
    id: MAIL_MODULE_ID,
    capabilities: async (ctx) => ({
      mail: { version: 1 },
      ...composeCapabilities(compose, ctx.deployment),
      ...(imageProxy ? { imageProxy: { version: 1 } } : {}),
      ...(options.templateSharing ? { templateSharing: { version: 1 } } : {}),
      ...(options.linking
        ? { mailLinking: mailLinkingCapability(options.linking, ctx.deployment) }
        : {}),
      // Push sync, when the server is not embedded in the app (`deployment: 'remote'`): what the
      // server subscribes for, and the caller's live ones.
      ...(sync?.push && ctx.deployment === 'remote'
        ? {
            push: await sync.push.capability(
              ctx.db,
              (await accessibleMailboxes(ctx, ctx.db)).map((mailbox) => mailbox.id),
              ctx.organizationId,
            ),
          }
        : {}),
    }),
    migrations: {
      schema: MAIL_SCHEMA,
      folder: fileURLToPath(new URL('./migrations', import.meta.url)),
    },
    commands: [
      ...createMailCommands(() => publish),
      setAppLabels,
      ...labelCommands,
      ...senderCommands,
      unsubscribe,
      ...(options.linking ? linkingCommands(options.linking) : []),
      ...(options.linking?.awaitsPassword
        ? [transferPasswordCommand(options.linking, options.linking.awaitsPassword)]
        : []),
      ...(sync?.commands ?? []),
      ...composeCommands(compose),
    ],
    entities: [...mailEntities],
    // Removal (unlink, purge) and export share the hook.
    dataLifecycle: {
      ...mailLifecycle({
        ...(sync ? { sync } : {}),
        ...(options.linking ? { credentials: options.linking.broker } : {}),
      }),
      ...mailArchiveLifecycle,
      // A home handed over: the person's views and home-kept settings go to the new home (the
      // handover's transaction, so a database or transaction executor is one).
      homeHandedOver: (tx, change) => moveHomeData(tx as Transaction, change),
    },
    scopeAccess: mailboxScopes,
    blobReferences: mailBlobReferences,
    blobReadable: mailBlobReadable,
    // With envelope encryption and the direct format's key both configured, the sweep re-seals
    // every direct-format secret (mail's and other modules') under envelope encryption.
    jobs: {
      ...sync?.jobs,
      ...(isEnvelopeCipher(envelope) ? { [RESEAL_SECRETS_JOB]: resealSecretsJob(envelope) } : {}),
    },
    localData: {
      tables: LOCAL_TABLES,
      afterRestore: async ({ db }) => {
        // Messages already back get their app labels now; the rest as they arrive.
        await relinkAllAppLabels(db);
        if (sync) await sync.afterRestore(db);
      },
    },
    eventTypes: [
      {
        type: MAIL_EVENT_TYPES.received,
        description: 'New mail from someone else arrived (incremental sync).',
        subject: MailEventSubject,
      },
      {
        type: MAIL_EVENT_TYPES.sent,
        description: 'Mail the user sent, here or elsewhere, was stored.',
        subject: MailEventSubject,
      },
    ],
    routes(api) {
      const { fastify, db } = api;
      database = db;
      publish = (organizationId, seq) =>
        api.publish(trustedScope(organizationId), { type: 'changes', seq });
      if (options.linking) registerLinkingRoutes(api, options.linking);
      registerComposeRoutes(api, compose);
      if (imageProxy) registerImageProxyRoute(api, imageProxy);
      if (sync?.push) registerPushRoutes(api, sync.push);
      if (sync) {
        sync.attach(db, options);
        fastify.addHook('onClose', async () => sync.close());
      }

      fastify.get(
        '/v1/mail/threads',
        { config: { apiScope: 'read', summary: 'Threads in a view or label' } },
        async (request) => {
          const ctx = api.context(request);
          const query = parse(ThreadListQuery, request.query, 'Invalid thread list query');
          const source = await resolveScope(ctx, db, query, resolveOptions);
          const page = await listThreads(db, source, decodeCursor(query.after), query.limit);
          return { ...page, threads: await hidePrivateAppLabels(ctx, db, page.threads) };
        },
      );

      fastify.get(
        '/v1/mail/threads/count',
        { config: { apiScope: 'read', summary: 'How many threads a view holds' } },
        async (request): Promise<ThreadCountResult> => {
          const ctx = api.context(request);
          const query = parse(ViewQuery, request.query, 'Invalid count query');
          return countView(db, await resolveScope(ctx, db, query, resolveOptions));
        },
      );

      fastify.get(
        '/v1/mail/threads/position',
        { config: { apiScope: 'read', summary: 'A thread’s position in a view' } },
        async (request): Promise<ThreadPositionResult> => {
          const ctx = api.context(request);
          const query = parse(PositionQuery, request.query, 'Invalid position query');
          const source = await resolveScope(ctx, db, query, resolveOptions);
          return { index: await positionInView(db, source, query.threadId) };
        },
      );

      fastify.get(
        '/v1/mail/threads/rank',
        { config: { apiScope: 'read', summary: 'How many threads of a view sort before a key' } },
        async (request): Promise<ThreadRankResponse> => {
          const ctx = api.context(request);
          const query = parse(ThreadRankQuery, request.query, 'Invalid rank query');
          const key = decodeCursor(query.sortKey)!;
          const source = await resolveScope(ctx, db, query, resolveOptions);
          return { rank: await rankInView(db, source, key) };
        },
      );

      fastify.get(
        '/v1/mail/threads/anchor',
        { config: { apiScope: 'read', summary: 'The page of a view around a thread' } },
        (request) => threadAnchor(api.context(request), db, request.query, resolveOptions),
      );

      fastify.get(
        '/v1/mail/threads/:id',
        { config: { apiScope: 'read', summary: 'A thread with its messages' } },
        async (request) => {
          const ctx = api.context(request);
          return threadDetail(ctx, db, param(request, 'thr'));
        },
      );

      /**
       * A message's sanitized body for `ctx`, as `GET /v1/mail/messages/:id/body` serves it
       * (`not_found` when the caller can't read it).
       */
      const renderBody = async (
        ctx: RequestContext,
        messageId: Id<'msg'>,
        requested: 'block' | 'allow',
        log: FastifyBaseLogger,
      ): Promise<MessageBody> => {
        const message = await readableMessage(ctx, db, messageId);
        // "Load images" for this message, or the sender's (or domain's) standing allow, which
        // applies only when the From address is authenticated (senders/authenticated.ts).
        const sender = message.addresses.from?.email.toLowerCase() ?? '';
        const standing =
          requested !== 'allow' &&
          sender !== '' &&
          (await senderDecisions(db, ctx, [sender])).get(sender)?.remoteImages === 'allow';
        const remoteImages =
          requested === 'allow' || (standing && (await authenticatedFrom(message)))
            ? 'allow'
            : 'block';
        let [body] = await db
          .select()
          .from(messageBodies)
          .where(
            organizationScope(ctx).where(messageBodies, eq(messageBodies.messageId, messageId)),
          );
        if (!body && options.fetchBody) {
          const fetched = await options.fetchBody({
            mailboxId: message.mailboxId,
            organizationId: message.organizationId,
            messageId,
            providerMessageId: message.providerMessageId,
          });
          if (fetched) {
            await db.transaction((tx) =>
              upsertBodies(
                tx,
                { id: message.mailboxId, organizationId: trustedScope(message.organizationId) },
                [
                  {
                    providerMessageId: message.providerMessageId,
                    html: fetched.html,
                    text: fetched.text,
                    messageRevision: message.revision,
                  },
                ],
              ),
            );
            [body] = await db
              .select()
              .from(messageBodies)
              .where(
                organizationScope(ctx).where(messageBodies, eq(messageBodies.messageId, messageId)),
              );
            // The text still shows when this fails; the CID route asks again for each image.
            await discoverInlineParts(db, options, message, fetched.html).catch((error) => {
              if (!(error instanceof ProviderError)) throw error;
              log.debug({ code: error.code }, 'inline attachments not listed');
            });
          }
        }
        if (!body) return { html: null, text: null, remoteImages: 0, policyVersion };
        const sanitize = options.sanitize;
        if (!sanitize || body.html === null) {
          return { html: null, text: body.text, remoteImages: 0, policyVersion };
        }
        // Proxied images carry the user's token, renewed hourly: so does the cached rendering.
        // A client session's images (a WebView sends no bearer header) carry signed URLs bound
        // to that session instead: its rendering is its own.
        const signer = api.signedBlobs(ctx);
        const minter =
          remoteImages === 'allow' && imageProxy
            ? signer
              ? imageProxy.signedMinter(signer)
              : imageProxy.minter(ctx.userId)
            : null;
        // Two cache entries: a rendering that rewrote no URL (no inline or proxied images) is
        // the same for every caller in this image mode; one that did is the caller's own (the
        // user's proxy token, or the client session's signed URLs).
        const plainKey = BodyCache.key(
          messageId,
          body.contentHash,
          policyVersion,
          `plain:${remoteImages}`,
        );
        const ownKey = BodyCache.key(
          messageId,
          body.contentHash,
          policyVersion,
          [
            minter ? `proxy:${ctx.userId}:${minter.expiresAt}` : remoteImages,
            ...(signer
              ? [`signed:${signer.sessionId}:${ctx.organizationId}:${signer.expiresAt}`]
              : []),
          ].join('|'),
        );
        const cached = bodies.get(plainKey) ?? bodies.get(ownKey);
        if (cached) return cached;
        let rewrote = false;
        const rewriteUrl = (url: string): string | null => {
          if (!/^cid:/i.test(url)) return null;
          const cid = normalizeCid(decodeURIComponentSafe(url.slice(4)));
          if (cid === '') return null;
          rewrote = true;
          const path = `/v1/mail/blobs/messages/${messageId}/cid/${encodePathSegment(cid)}`;
          return blobUrl(signer ? signer.sign(path) : path);
        };
        const proxyImage = minter
          ? (url: string) => {
              rewrote = true;
              return minter.proxy(url);
            }
          : null;
        const sanitized = sanitize(body.html, {
          rewriteUrl,
          remoteImages,
          ...(proxyImage ? { proxyImage } : {}),
        });
        const result: MessageBody = {
          html: sanitized.html,
          text: body.text,
          remoteImages: sanitized.remoteImages,
          remoteImagesAllowed: remoteImages === 'allow',
          policyVersion,
        };
        bodies.set(rewrote ? ownKey : plainKey, result);
        return result;
      };

      fastify.get(
        '/v1/mail/messages/:id/body',
        {
          // Never compressed: mail anyone can send, beside image tokens (compression.ts, BREACH).
          config: { apiScope: 'read', compress: false, summary: 'A message’s sanitized body' },
        },
        async (request): Promise<MessageBody> => {
          const ctx = api.context(request);
          const messageId = param(request, 'msg');
          const query = parse(MessageBodyQuery, request.query, 'Invalid body query');
          return renderBody(ctx, messageId, query.remoteImages, request.log);
        },
      );

      fastify.post(
        '/v1/mail/bodies',
        {
          // Never compressed: mail anyone can send, beside image tokens (compression.ts, BREACH).
          config: {
            apiScope: 'read',
            compress: false,
            summary: 'Sanitized bodies of up to 50 messages',
          },
        },
        async (request): Promise<BodyPrefetchResponse> => {
          const ctx = api.context(request);
          const { messageIds } = parse(BodyPrefetchRequest, request.body, 'Invalid body request');
          const bodies: BodyPrefetchResponse['bodies'] = [];
          const missing: Id<'msg'>[] = [];
          let bytes = 0;
          const deadline = Date.now() + (options.bodyPrefetchTimeMs ?? BODY_PREFETCH_MAX_MS);
          for (const messageId of new Set(messageIds)) {
            // Past the size or time budget the rest are listed as missing, for the next request.
            if (bytes >= BODY_PREFETCH_MAX_BYTES || Date.now() >= deadline) {
              missing.push(messageId);
              continue;
            }
            try {
              const body = await renderBody(ctx, messageId, 'block', request.log);
              bytes += Buffer.byteLength(body.html ?? '') + Buffer.byteLength(body.text ?? '');
              bodies.push({ messageId, body });
            } catch (error) {
              // Unreadable here (no access, deleted) or not fetchable from the provider now.
              const unreadable = error instanceof ServerError && error.code === 'not_found';
              if (!unreadable && !(error instanceof ProviderError)) throw error;
              missing.push(messageId);
            }
          }
          return { bodies, missing };
        },
      );

      fastify.get(
        '/v1/mail/search',
        { config: { apiScope: 'read', summary: 'Search mail' } },
        async (request) => {
          const ctx = api.context(request);
          const query = parse(SearchQuery, request.query, 'Invalid search query');
          const found = await searchThreads(
            ctx,
            {
              db,
              ...(options.providerSearch ? { providerSearch: options.providerSearch } : {}),
              ...(options.search ? { plan: options.search } : {}),
              log: request.log,
            },
            query,
          );
          return { ...found, threads: await hidePrivateAppLabels(ctx, db, found.threads) };
        },
      );

      api.blob('/v1/mail/blobs/messages/:id/cid/:cid', async (ctx, request) => {
        const messageId = param(request, 'msg');
        const { cid } = request.params as { cid?: string };
        const contentId = normalizeCid(cid ?? '');
        if (contentId === '') return null;
        const find = async () =>
          (
            await db
              .select()
              .from(attachments)
              .where(
                organizationScope(ctx).where(
                  attachments,
                  and(eq(attachments.messageId, messageId), eq(attachments.contentId, contentId)),
                ),
              )
              .limit(1)
          )[0];
        const row = await find();
        if (row) return serveAttachment(api, ctx, row);
        // Still answer 404 only after the access check, so ids cannot be probed.
        const message = await readableMessage(ctx, db, messageId);
        // Metadata may not have covered it: reading the body lists what it references.
        await messageBody(db, options, message).catch((error) => {
          if (!(error instanceof ProviderError)) throw error;
        });
        const found = await find();
        return found ? serveAttachment(api, ctx, found) : null;
      });

      api.blob('/v1/mail/blobs/attachments/:id', async (ctx, request) => {
        const attachmentId = param(request, 'att');
        const [row] = await db
          .select()
          .from(attachments)
          .where(organizationScope(ctx).where(attachments, eq(attachments.id, attachmentId)));
        if (!row) return null;
        return serveAttachment(api, ctx, row);
      });
    },
  });
}

/**
 * `encodeURIComponent` plus the characters it leaves alone that a strict URL check (the
 * sanitizer's) may refuse in a URL: `! ' ( ) * ~`.
 */
export function encodePathSegment(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*~]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** The module without provider hooks or sanitizer (bodies served as text only). */
export const mailModule = createMailModule();
