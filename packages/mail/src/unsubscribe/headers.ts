// SPDX-License-Identifier: AGPL-3.0-only

// Ingest: turns a message's captured list and authentication headers into what is stored on
// `mail.messages` (`list_id`, `unsubscribe`). Only validated targets are kept; the one-click
// evidence is kept as found and judged on the user's click (policy.ts).
import type { CapturedHeader } from '@cophrase/mail-providers';
import type { MessageUnsubscribe } from '../schema.ts';
import { storableHttps, UNSUBSCRIBE_POLICY } from './policy.ts';

const MAX_LIST_ID_LENGTH = 255;

function all(headers: readonly CapturedHeader[], name: string): string[] {
  return headers.filter((h) => h.name.toLowerCase() === name).map((h) => h.value);
}

function first(headers: readonly CapturedHeader[], name: string): string | null {
  return all(headers, name)[0] ?? null;
}

/** `List-Id: Name <id.example.com>` → `id.example.com` (RFC 2919), lowercased. */
export function parseListId(value: string | null): string | null {
  if (!value) return null;
  const bracketed = /<([^<>]+)>/.exec(value)?.[1] ?? value;
  const id = bracketed.trim().toLowerCase();
  if (id === '' || id.length > MAX_LIST_ID_LENGTH || /[\s<>]/.test(id)) return null;
  return id;
}

/** The `<...>` URIs of `List-Unsubscribe` (RFC 2369), in order. */
function listUris(value: string): string[] {
  return [...value.matchAll(/<\s*([^<>]+?)\s*>/g)].map((match) => match[1]!.replace(/\s+/g, ''));
}

function parseMailto(uri: string): string | null {
  if (!/^mailto:/i.test(uri) || uri.length > UNSUBSCRIBE_POLICY.maxUrlLength) return null;
  try {
    const url = new URL(uri);
    return url.pathname.includes('@') ? url.toString() : null;
  } catch {
    return null;
  }
}

export interface StoredListHeaders {
  listId: string | null;
  unsubscribe: MessageUnsubscribe | null;
}

/** What ingest stores for a message's captured headers. */
export function listHeadersFrom(headers: readonly CapturedHeader[]): StoredListHeaders {
  const listId = parseListId(first(headers, 'list-id'));
  const raw = first(headers, 'list-unsubscribe');
  if (!raw) return { listId, unsubscribe: null };
  let https: string | null = null;
  let mailto: string | null = null;
  for (const uri of listUris(raw)) {
    if (!https && /^https:/i.test(uri)) https = storableHttps(uri)?.toString() ?? null;
    if (!mailto) mailto = parseMailto(uri);
  }
  if (!https && !mailto) return { listId, unsubscribe: null };
  // RFC 8058: the header must contain exactly this key and value. This only tells the client a
  // one-click may be possible; the click re-reads and verifies the headers (policy.ts).
  const post = all(headers, 'list-unsubscribe-post');
  const oneClick = https !== null && post.length > 0 && post[0]!.trim() === UNSUBSCRIBE_POLICY.body;
  const unsubscribe: MessageUnsubscribe = { https, mailto, oneClick };
  return { listId, unsubscribe };
}
