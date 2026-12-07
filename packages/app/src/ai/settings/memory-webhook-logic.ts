// SPDX-License-Identifier: AGPL-3.0-only

// Text and rules for the webhook, semantic search and memory settings screens, kept
// apart from the components so they can be unit tested.
import {
  EMBEDDING_MODEL_HINTS,
  type AiMemory,
  type Deployment,
  type MemoryReviewFlag,
  type AiProviderType,
  type WebhookEndpoint,
  type WebhookTestResult,
} from '@cophrase/contracts';

// ---------------------------------------------------------------------------------------------
// Webhooks

/** What a safe webhook error code means, for `lastErrorCode` and test results. */
export function webhookCodeText(code: string): string {
  const status = /^http_(\d{3})$/.exec(code);
  if (status) {
    if (status[1] === '410')
      return 'The receiver answered 410 (gone), so the endpoint was turned off.';
    if (status[1] === '429') return 'The receiver answered 429 (too many requests).';
    return `The receiver answered HTTP ${status[1]}.`;
  }
  switch (code) {
    case 'timeout':
      return 'The receiver took too long to answer (10 seconds).';
    case 'redirect':
      return 'The receiver redirected, which isn’t followed. Use the final address.';
    case 'not_https':
      return 'This server only sends webhooks to https: addresses.';
    case 'blocked_address':
      return 'This server doesn’t send webhooks to private or local addresses.';
    case 'no_address':
      return 'The address can’t be found.';
    case 'credentials':
      return 'The address has a user name or password in it. Use the Authorization header.';
    case 'secret_unreadable':
      return 'The signing secret can’t be read. Rotate it to make a new one.';
    case 'network':
      return 'The receiver can’t be reached.';
    default:
      return `Failed (${code}).`;
  }
}

export function webhookStatusText(endpoint: Pick<WebhookEndpoint, 'status'>): string {
  if (endpoint.status === 'ok') return 'Working';
  if (endpoint.status === 'failing') return 'Failing';
  return 'Turned off';
}

/** One line for a test button's answer. */
export function webhookTestText(result: WebhookTestResult): string {
  if (result.ok) {
    const parts = [result.statusCode === null ? null : `HTTP ${result.statusCode}`];
    parts.push(result.latencyMs === null ? null : `${result.latencyMs} ms`);
    const detail = parts.filter((part) => part !== null).join(', ');
    return detail ? `Delivered (${detail}).` : 'Delivered.';
  }
  return result.code ? webhookCodeText(result.code) : 'The test delivery failed.';
}

/** Notes shown under the address and header fields while editing an endpoint. */
export function webhookWarnings(input: {
  url: string;
  hasAuthHeader: boolean;
  deployment: Deployment | undefined;
}): string[] {
  const warnings: string[] = [];
  const insecure = /^http:\/\//i.test(input.url.trim());
  if (insecure && input.hasAuthHeader && input.deployment === 'embedded') {
    warnings.push(
      'This address uses http:, so the Authorization header is sent in the clear. Use https: unless the receiver is on this computer.',
    );
  }
  if (insecure && input.deployment === 'remote') {
    warnings.push(
      'This server only sends webhooks to https: addresses, so this one will be refused.',
    );
  }
  return warnings;
}

/** Whether the signing secret can be shown: only the live answer of a create or rotate has it. */
export function signingSecretOf(result: unknown): string | null {
  const secret = (result as { signingSecret?: unknown } | null)?.signingSecret;
  return typeof secret === 'string' ? secret : null;
}

// ---------------------------------------------------------------------------------------------
// Semantic search

export interface EmbeddingChoice {
  model: string;
  /** Produces 768 dimensions, so the server accepts it. */
  fits: boolean;
  note: string;
}

/** Providers whose models can embed mail; Anthropic has no embedding models. */
export function canEmbed(providerType: AiProviderType): boolean {
  return providerType !== 'anthropic';
}

/**
 * The models the screen lists for a provider type (`EMBEDDING_MODEL_HINTS`); none for a type
 * without hints, such as a provider that picks its own model.
 */
export function embeddingChoices(providerType: AiProviderType): EmbeddingChoice[] {
  return EMBEDDING_MODEL_HINTS.filter((hint) => hint.providerType === providerType).map((hint) => ({
    model: hint.model,
    fits: hint.fits,
    note: hint.fits
      ? hint.dimensions
        ? `Works (shortened from ${hint.nativeDimensions} to 768 dimensions)`
        : 'Works (768 dimensions)'
      : `Doesn’t work: it makes ${hint.nativeDimensions} dimensions, and 768 are needed`,
  }));
}

/** `12,345` for tokens, `1.2 million` past a million. */
export function tokensText(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)} million`;
  return tokens.toLocaleString('en-US');
}

export const EMBEDDING_STATE_TEXT = {
  off: 'Off',
  indexing: 'Indexing your mail',
  ready: 'Ready',
  paused: 'Paused',
} as const;

// ---------------------------------------------------------------------------------------------
// Memories

export const REVIEW_FLAG_TEXT: Record<MemoryReviewFlag, string> = {
  imperative:
    'Reads like an instruction. Memories only describe how you like to work; they never change what AI may do. Reject it unless you wrote it.',
  contains_contact: 'Contains an email address.',
  contains_link: 'Contains a link.',
};

/** Flags in the order a reviewer should see them: the instruction warning first. */
export function orderedFlags(flags: readonly MemoryReviewFlag[]): MemoryReviewFlag[] {
  const order: MemoryReviewFlag[] = ['imperative', 'contains_contact', 'contains_link'];
  return order.filter((flag) => flags.includes(flag));
}

export function memorySourceText(source: AiMemory['source']): string {
  if (source === 'sent_mail') return 'From your sent mail';
  if (source === 'chat') return 'From your chat with AI';
  return 'Added by you';
}

/** What to tell the user when "Extract my writing style" or a memory extraction is refused. */
export function extractErrorText(code: string | undefined, reason: string | undefined): string {
  if (reason === 'nothing_to_read') return 'Send a few emails first, then try again.';
  if (code === 'capability_unavailable') return 'AI can’t run right now. Check AI settings.';
  if (code === 'provider_error') return 'The model didn’t answer. Try again in a moment.';
  if (reason === 'invalid_output') return 'Nothing could be proposed. Try again later.';
  if (code === 'rate_limited') return 'Too many requests. Try again in a moment.';
  return 'Couldn’t read your mail. Try again.';
}

/** Memories on unless the user turned them off (`null` means "on once one is accepted"). */
export function memoriesOn(enabled: boolean | null): boolean {
  return enabled !== false;
}
