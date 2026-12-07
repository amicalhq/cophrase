// SPDX-License-Identifier: AGPL-3.0-only

export * from './access.ts';
export * from './account/errors.ts';
export * from './access-hooks.ts';
export { archiveThreadsAtProvider, type ProviderArchiveInput } from './triage/provider-archive.ts';
export * from './blob-cache.ts';
export * from './body-cache.ts';
export * from './broker/secrets.ts';
export * from './broker/secrets-sweep.ts';
export * from './broker/self-broker.ts';
export * from './commands.ts';
export * from './credentials.ts';
export * from './cursor.ts';
export * from './entities.ts';
export {
  canSendCalendarReply,
  queueCalendarReply,
  type CalendarReplyRequest,
  type QueuedCalendarReply,
} from './send/imip.ts';
export {
  MAIL_EVENT_TYPES,
  registerIngestHandler,
  type DomainEventSink,
  type IngestEvent,
  type MailDomainEvent,
  type IngestHandler,
  type IngestPoint,
  type IngestedMessage,
  type SentEvent,
} from './hooks.ts';
export * from './linking/index.ts';
export * from './limits.ts';
export * from './local-only.ts';
export * from './mappers.ts';
export * from './oauth/clients.ts';
export * from './oauth/pkce.ts';
export * from './oauth/token.ts';
export { inQuietHours } from './notify/decide.ts';
export * from './module.ts';
export * from './options.ts';
export * from './read.ts';
export * from './repository.ts';
export * from './search/execute.ts';
export * from './search/parser.ts';
export * from './search/search.ts';
export * from './views.ts';
export * from './views/home.ts';
export { aiProvenance, type AiProvenance } from './ai-provenance.ts';
export { setAppLabels } from './labels/app-labels.ts';
/** Plain text as the HTML the send path uses for it (escaped, line breaks as `<br>`). */
export { plainTextHtml } from './quote/outgoing.ts';
export {
  addLabelExample,
  type AddExampleRefusal,
  countAiLabels,
  createLabel,
  deleteLabel,
  labelCommands,
  updateLabel,
} from './labels/commands.ts';
export { relinkAllAppLabels, relinkAppLabels } from './labels/relink.ts';
export { mailModule as default } from './module.ts';
export * from './sync/index.ts';
export * from './sync/reconnect.ts';
export * from './senders/block.ts';
export * from './senders/ingest.ts';
export * from './senders/resolve.ts';
export type { UnsubscribeOptions } from './unsubscribe/command.ts';
// Whose authentication results a mailbox trusts, and our own DKIM check where none is trusted.
export {
  canAuthenticate,
  trustFor,
  type ReceiverTrust,
  type TrustedMailbox,
} from './auth-results.ts';
export {
  DkimTemporaryError,
  OWN_DKIM_MAX_BYTES,
  ownDkimAuthenticatesFrom,
  type OwnDkimOptions,
} from './own-dkim.ts';
// The resolved-address policy, shared with other modules that connect to user-supplied hosts.
export {
  checkResolvedAddresses,
  isForbiddenAddress,
  type ResolvedAddress,
} from './unsubscribe/policy.ts';
// The image proxy (optional, host-enabled): options for `createMailModule({ imageProxy })` and its policy.
export {
  ImageProxy,
  fetchImage,
  type ImageProxyOptions,
  type ImageProxyOutcome,
  type ImageProxyRefusal,
} from './image-proxy/proxy.ts';
export { IMAGE_PROXY_POLICY, checkImageUrl, sniffImage } from './image-proxy/policy.ts';
export {
  imageProxyExpiry,
  imageProxyKey,
  mintImageProxyToken,
  verifyImageProxyToken,
} from './image-proxy/token.ts';
export type { DialTarget, Dialer, Resolver } from './net/safe-request.ts';
export * from './lifecycle.ts';
// Push sync (optional, host-enabled): settings, the provider subscriptions service and its endpoints.
export {
  PUSH_JOB,
  PUSH_PATHS,
  PUSH_SWEEP_JOB,
  PushSync,
  secretHash,
  secretMatches,
  type CalendarPushTargets,
  type PushCapabilityValue,
  type PushReply,
  type PushSettings,
} from './push/service.ts';
export { OidcVerifier, type OidcRefusal, type OidcResult } from './push/oidc.ts';
// A mailbox's pending mirrors of its owner's mirrored app labels (after it is linked or its owner changes).
export { createMirrorsForMailbox } from './mirrors/toggle.ts';
export { hidePrivateAppLabels } from './labels/visibility.ts';
// Public avatars (logos, Gravatar): the server-wide lookup service, its routes and upstream client.
export * from './avatars/public/index.ts';
