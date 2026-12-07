// SPDX-License-Identifier: AGPL-3.0-only

// Test support for the `ai` module (`@cophrase/ai/testing`). No test calls a real model or
// webhook target.
export {
  FAKE_EMBEDDING_MODEL,
  FakeAiProvider,
  FakeAiProviderError,
  answerAll,
  cosineSimilarity,
  fakeEmbedding,
  fakeTierSettings,
  modelForTier,
  type FakeCall,
  type FakeErrorKind,
  type FakeMatcher,
  type FakeReply,
  type FakeScript,
  type FakeStreamOptions,
  type FakeToolCall,
} from './fake-provider.ts';
export { fakeAiSettings } from './settings.ts';
export {
  FakeWebhookReceiver,
  verifyWebhookSignature,
  webhookSignature,
  type FakeWebhookResponse,
  type ReceivedWebhook,
} from './webhook-receiver.ts';
// Where webhook attempts connect (after the egress check), for suites that run the real server.
export { setWebhookTransport, type WebhookFetchFor } from '../webhooks/transport.ts';
