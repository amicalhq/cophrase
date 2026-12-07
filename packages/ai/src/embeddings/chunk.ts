// SPDX-License-Identifier: AGPL-3.0-only

// A message's text for embedding: subject and sender, then the body with quoted history and
// the signature stripped, cut into chunks of at most `embeddingChunkTokens` (about 4 characters
// a token, as the runtime estimates), at most `MAX_CHUNKS_PER_MESSAGE` per message. Every
// message gets at least one chunk (its subject and snippet), so the job's anti-join always moves
// on. The text never leaves this module except to the user's own embedding provider.
import { AI_LIMITS } from '@cophrase/contracts';
import { createHash } from 'node:crypto';
import { bodyText, CHARS_PER_TOKEN } from '../runtime/budget.ts';

/** Chunks one message gives at most. */
export const MAX_CHUNKS_PER_MESSAGE = 4;
/** Characters per chunk. */
export const CHUNK_CHARS = AI_LIMITS.embeddingChunkTokens * CHARS_PER_TOKEN;

export interface ChunkSource {
  subject: string;
  from: { name?: string | null; email: string } | null | undefined;
  snippet: string;
  body: { text?: string | null; html?: string | null } | null;
}

export interface MessageChunk {
  chunk: number;
  text: string;
  contentHash: string;
}

/** Cuts the body at a conventional signature separator ("-- " on its own line). */
export function stripSignature(text: string): string {
  const match = /\n-- ?\n/.exec(`\n${text}`);
  return match ? `\n${text}`.slice(0, match.index).slice(1) : text;
}

function splitText(text: string, size: number, max: number): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > 0 && out.length < max) {
    if (rest.length <= size) {
      out.push(rest);
      break;
    }
    let cut = rest.slice(0, size);
    const space = cut.search(/\s\S*$/);
    if (space >= size * 0.7) cut = cut.slice(0, space);
    out.push(cut.trim());
    rest = rest.slice(cut.length).trim();
  }
  return out;
}

export function contentHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

/** The chunks to embed for one message (see the header). */
export function messageChunks(source: ChunkSource): MessageChunk[] {
  const sender = source.from
    ? source.from.name
      ? `${source.from.name} <${source.from.email}>`
      : source.from.email
    : '';
  const header = [`Subject: ${source.subject}`, sender ? `From: ${sender}` : '']
    .filter(Boolean)
    .join('\n');
  // Long enough for every chunk; `bodyText` strips quoted history (text and HTML bodies).
  const body = source.body
    ? stripSignature(bodyText(source.body, AI_LIMITS.embeddingChunkTokens * MAX_CHUNKS_PER_MESSAGE))
    : '';
  const text = `${header}\n\n${(body.trim() || source.snippet).replace(/[ \t]+/g, ' ')}`
    .replace(/\n{3,}/g, '\n\n')
    .replace(/…$/, '');
  return splitText(text, CHUNK_CHARS, MAX_CHUNKS_PER_MESSAGE).map((piece, chunk) => ({
    chunk,
    text: piece,
    contentHash: contentHash(piece),
  }));
}
