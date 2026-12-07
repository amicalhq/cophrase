// SPDX-License-Identifier: AGPL-3.0-only

// Injected behavior: the module stays free of provider and sanitizer code. The sync engine
// supplies the provider hooks; the host supplies the HTML sanitizer.
import type { Id } from '@cophrase/ids';
import type { BlobService } from '@cophrase/server';
import type { ProviderAttachment, ProviderBody, ProviderMessage } from '@cophrase/mail-providers';
import type { BlobCache } from './blob-cache.ts';
import type { DomainEventSink } from './hooks.ts';
import type { MailSync } from './sync/index.ts';
import type { LinkingOptions } from './linking/options.ts';
import type { OutgoingHtmlSanitizer } from './quote/outgoing.ts';
import type { AvatarFetchLimiter } from './avatars/limiter.ts';
import type { AvatarAdapterAccess } from './avatars/resolve.ts';
import type { PublicAvatarLookup } from './avatars/source.ts';
import type { SearchPlanOptions } from './search/execute.ts';

export interface SanitizeOptions {
  /**
   * Rewrites a URL found in the HTML. Returns the replacement for `cid:` references (the
   * module's blob URL) and null for anything else, which the sanitizer handles by its policy.
   */
  rewriteUrl: (url: string) => string | null;
  /** `block`: remote images become placeholders and are counted. */
  remoteImages: 'block' | 'allow';
  /**
   * In `allow` mode with the image proxy (when the host enables it): the proxied URL for a remote image URL,
   * or null to drop the image. Absent: allowed remote images keep their own URL.
   */
  proxyImage?: (url: string) => string | null;
}

export interface SanitizeResult {
  html: string;
  /** Remote images blocked in this rendering. */
  remoteImages: number;
}

export type SanitizeFn = (html: string, options: SanitizeOptions) => SanitizeResult;

export interface ProviderMessageRef {
  mailboxId: Id<'mbx'>;
  organizationId: Id<'org'>;
  messageId: Id<'msg'>;
  providerMessageId: string;
}

export interface BlobFetchRequest extends ProviderMessageRef {
  attachmentId: Id<'att'>;
  attachment: ProviderAttachment;
  signal?: AbortSignal;
}

/** Fetches an attachment or inline part from the provider; null when it is gone. */
export type FetchBlobFn = (request: BlobFetchRequest) => Promise<Uint8Array | null>;

/** Fetches a body that was not prefetched; null when the provider has none. */
export type FetchBodyFn = (
  request: ProviderMessageRef & { signal?: AbortSignal },
) => Promise<ProviderBody | null>;

/** Every attachment of a message; null when the provider has no list to give. */
export type FetchAttachmentsFn = (
  request: ProviderMessageRef & { signal?: AbortSignal },
) => Promise<ProviderAttachment[] | null>;

export interface ProviderSearchRequest {
  mailboxId: Id<'mbx'>;
  organizationId: Id<'org'>;
  /** The user's raw query; adapters translate operators. */
  query: string;
  limit: number;
  signal?: AbortSignal;
}

/** A message's full raw header list from the provider (unsubscribe clicks); null when unavailable. */
export type FetchHeadersFn = (
  request: ProviderMessageRef,
) => Promise<{ name: string; value: string }[] | null>;

/** Provider-side search for mail outside local coverage. Results are stored, then merged. */
export type ProviderSearchFn = (request: ProviderSearchRequest) => Promise<ProviderMessage[]>;

import type { UnsubscribeOptions } from './unsubscribe/command.ts';
import type { ImageProxyOptions } from './image-proxy/proxy.ts';

export interface MailModuleOptions {
  /**
   * The HTML sanitizer. Without one, bodies are served as text only (`html: null`): the
   * module never returns unsanitized HTML.
   */
  sanitize?: SanitizeFn;
  /** The sanitizer's policy version; part of the body cache key. Default 1. */
  sanitizePolicyVersion?: number;
  /**
   * The outgoing HTML profile (`createOutgoingSanitizer()` from `@cophrase/sanitize`): every
   * provider push and send re-cleans the draft's HTML with it (src/quote/outgoing.ts). Without
   * one, outgoing HTML cannot be built (`OutgoingHtmlError`): the module never sends the
   * client's HTML as is.
   */
  outgoing?: OutgoingHtmlSanitizer;
  /**
   * Every origin the API is reached under (outside the app: its allowed origins and public URL).
   * Their URLs never leave in outgoing HTML except as `cid:` of an attached part.
   */
  localOrigins?: readonly string[];
  /**
   * The avatar pipeline (src/avatars/): the per-user map resolved in the background by the
   * `mail.avatars` job. Person photos need `blobs` and the sync engine's adapters.
   */
  avatars?: {
    /**
     * The server's public avatar service (logos, Gravatar). Without one the server keeps person
     * photos only, and `avatars.publicImageBase` is the local public image route.
     */
    public?: PublicAvatarLookup;
    /**
     * Honour each user's "Where lookups go" choice (`privacy.avatars.upstream`), and report the
     * upstream's origin to clients (`AvatarsCapability.lookupUpstream`) so they can offer it. The
     * server built into the desktop app sets this; without it public avatars resolve as configured.
     */
    userUpstream?: boolean;
    /** Provider photo calls (tests); default the sync engine's adapters. */
    adapters?: AvatarAdapterAccess;
    /** Fetch limits (tests); default one limiter per process (4 at once, 1 per host). */
    limiter?: AvatarFetchLimiter;
    /** Composer-chip resolutions one user may cause per minute. Default 60. */
    perUserPerMinute?: number;
  };
  /**
   * The owned blob store (uploads, forwarded originals, signature and template images): the
   * same instance the host gives `createPlatformModule`. Writes that store a blob id call
   * `requireForReference` in their transaction.
   */
  blobs?: BlobService;
  /**
   * Builds the URL clients load a blob route from, e.g. `cophrase://` in the desktop app.
   * Default: the route path itself (`/v1/mail/blobs/...`).
   */
  blobUrl?: (path: string) => string;
  /** The time budget of one body prefetch (`BODY_PREFETCH_MAX_MS` by default; tests). */
  bodyPrefetchTimeMs?: number;
  /** Attachment and inline-image cache. Without one, every blob request goes to `fetchBlob`. */
  blobCache?: BlobCache;
  fetchBlob?: FetchBlobFn;
  fetchBody?: FetchBodyFn;
  fetchAttachments?: FetchAttachmentsFn;
  providerSearch?: ProviderSearchFn;
  fetchHeaders?: FetchHeadersFn;
  /**
   * The image proxy (optional, host-enabled; src/image-proxy/): allowed remote images in served bodies load
   * through `GET /v1/image-proxy` and the `imageProxy` capability is reported. Without it (direct
   * mode) the client loads allowed images itself.
   */
  imageProxy?: ImageProxyOptions;
  /** One-click unsubscribe: trusted receivers per provider; test seams (src/unsubscribe/). */
  unsubscribe?: UnsubscribeOptions;
  /** Sanitized-body LRU. Defaults: 500 entries, 32 MiB. */
  bodyCache?: { maxEntries?: number; maxBytes?: number };
  search?: SearchPlanOptions;
  /** Clock for check-in checkpoints in list views (tests pass a fake one). */
  now?: () => Date;
  /**
   * Mailbox linking (OAuth routes, `mail.mailbox.link_imap`, bring-your-own OAuth clients)
   * through the `self` credential broker. Without it those routes and commands do not exist.
   */
  linking?: LinkingOptions;
  /**
   * Templates may be shared with everyone in the organization (`visibility: organization`): every
   * member reads them, only the author changes them, and the `templateSharing` capability is
   * reported. Default false: such a template is refused.
   */
  templateSharing?: boolean;
  /**
   * The sync engine (`createMailSync`). It adds the sync, purge and scheduler jobs, the remove
   * and resync commands, the post-restore re-sync, and supplies `fetchBody`, `fetchBlob` and
   * `providerSearch` unless they are given explicitly.
   */
  sync?: MailSync;
  /**
   * Where new mail's domain events go (`mail.received`, `mail.sent`; see src/hooks.ts). Per
   * server instance: the composition passes the consuming module's sink (the `ai` module's);
   * without one no events are written.
   */
  domainEvents?: DomainEventSink;
}

/** The shape of `@cophrase/sanitize`'s sanitizer that `sanitizerFrom` adapts. */
export interface ExternalSanitizer {
  sanitize(
    html: string,
    options: {
      rewriteUrl: (kind: 'cid' | 'attachment', ref: string) => string;
      remoteImages: 'block' | 'allow';
      proxyImage?: (url: string) => string;
    },
  ): { html: string; remoteImages: number; unrenderable: boolean };
}

/**
 * Adapts a full sanitizer (`createSanitizer` from `@cophrase/sanitize`) to the module's
 * `SanitizeFn`: `cid:` references become blob URLs, anything else it asks to rewrite is
 * dropped. Unrenderable HTML (over the size or depth caps) is served as empty HTML.
 */
export function sanitizerFrom(sanitizer: ExternalSanitizer): SanitizeFn {
  return (html, options) => {
    const proxyImage = options.proxyImage;
    const result = sanitizer.sanitize(html, {
      remoteImages: options.remoteImages,
      // An empty result fails the sanitizer's URL check, which drops the image.
      ...(proxyImage ? { proxyImage: (url: string) => proxyImage(url) ?? '' } : {}),
      rewriteUrl: (kind, ref) => {
        if (kind !== 'cid') return '';
        let cid = ref;
        try {
          cid = decodeURIComponent(ref);
        } catch {
          return '';
        }
        return options.rewriteUrl(`cid:${cid}`) ?? '';
      },
    });
    return { html: result.html, remoteImages: result.remoteImages };
  };
}
