// SPDX-License-Identifier: AGPL-3.0-only

// A small MIME structure parser for the Gmail fake: it turns a raw message into the part tree
// Gmail returns for `format=full`. It handles what test messages use (multipart nesting, base64,
// quoted-printable, 7bit/8bit); real-world MIME edge cases are out of scope.
import type { GmailHeader, GmailMessagePart } from './types.ts';

export interface MimeNode {
  headers: GmailHeader[];
  mimeType: string;
  filename: string;
  /** Decoded content of a leaf part; empty for multiparts. */
  content: Uint8Array;
  children: MimeNode[];
}

function splitHeaderBody(raw: string): [string, string] {
  const crlf = raw.indexOf('\r\n\r\n');
  const lf = raw.indexOf('\n\n');
  if (crlf !== -1 && (lf === -1 || crlf <= lf)) return [raw.slice(0, crlf), raw.slice(crlf + 4)];
  if (lf !== -1) return [raw.slice(0, lf), raw.slice(lf + 2)];
  return [raw, ''];
}

export function parseHeaders(block: string): GmailHeader[] {
  const headers: GmailHeader[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && headers.length > 0) {
      const last = headers[headers.length - 1] as GmailHeader;
      last.value += ` ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    headers.push({ name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() });
  }
  return headers;
}

export function headerValue(headers: GmailHeader[], name: string): string | null {
  const lower = name.toLowerCase();
  return headers.find((h) => h.name.toLowerCase() === lower)?.value ?? null;
}

/** `type/sub; a="b"; c=d` → `['type/sub', { a: 'b', c: 'd' }]`. */
export function parseParams(value: string | null): [string, Record<string, string>] {
  if (!value) return ['', {}];
  const [head = '', ...rest] = value.split(';');
  const params: Record<string, string> = {};
  for (const piece of rest) {
    const eq = piece.indexOf('=');
    if (eq === -1) continue;
    const key = piece.slice(0, eq).trim().toLowerCase();
    params[key] = piece
      .slice(eq + 1)
      .trim()
      .replace(/^"(.*)"$/, '$1');
  }
  return [head.trim().toLowerCase(), params];
}

function decodeQuotedPrintable(text: string): Uint8Array {
  const bytes: number[] = [];
  const soft = text.replace(/=\r?\n/g, '');
  for (let i = 0; i < soft.length; i += 1) {
    const char = soft[i] as string;
    if (char === '=' && /^[0-9A-Fa-f]{2}$/.test(soft.slice(i + 1, i + 3))) {
      bytes.push(parseInt(soft.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(...new TextEncoder().encode(char));
    }
  }
  return new Uint8Array(bytes);
}

function decodeContent(body: string, encoding: string): Uint8Array {
  switch (encoding.toLowerCase()) {
    case 'base64':
      return new Uint8Array(Buffer.from(body.replace(/\s+/g, ''), 'base64'));
    case 'quoted-printable':
      return decodeQuotedPrintable(body);
    default:
      return new TextEncoder().encode(body);
  }
}

export function parseMimeTree(raw: string): MimeNode {
  const [headerBlock, body] = splitHeaderBody(raw);
  const headers = parseHeaders(headerBlock);
  const [mimeType, params] = parseParams(headerValue(headers, 'Content-Type'));
  const [, dispositionParams] = parseParams(headerValue(headers, 'Content-Disposition'));
  const filename = dispositionParams.filename ?? params.name ?? '';
  const type = mimeType || 'text/plain';
  if (type.startsWith('multipart/') && params.boundary) {
    const delimiter = `--${params.boundary}`;
    const children: MimeNode[] = [];
    const sections = body.split(new RegExp(`\\r?\\n?${escapeRegExp(delimiter)}`));
    // sections[0] is the preamble; a section starting with `--` is the closing delimiter.
    for (const section of sections.slice(1)) {
      if (section.startsWith('--')) break;
      children.push(parseMimeTree(section.replace(/^[ \t]*\r?\n/, '')));
    }
    return { headers, mimeType: type, filename, content: new Uint8Array(), children };
  }
  const encoding = headerValue(headers, 'Content-Transfer-Encoding') ?? '7bit';
  return {
    headers,
    mimeType: type,
    filename,
    content: decodeContent(body.replace(/\r?\n$/, ''), encoding),
    children: [],
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Gmail payload with partIds (`''`, `0`, `0.1`, ...); leaves with a filename get attachmentIds. */
export function toGmailPayload(
  node: MimeNode,
  attachmentId: (partId: string) => string,
  partId = '',
): GmailMessagePart {
  const part: GmailMessagePart = {
    partId,
    mimeType: node.mimeType,
    filename: node.filename,
    headers: node.headers,
  };
  if (node.children.length > 0) {
    part.body = { size: 0 };
    part.parts = node.children.map((child, i) =>
      toGmailPayload(child, attachmentId, partId === '' ? String(i) : `${partId}.${i}`),
    );
  } else if (node.filename) {
    part.body = { attachmentId: attachmentId(partId), size: node.content.byteLength };
  } else {
    part.body = {
      size: node.content.byteLength,
      data: Buffer.from(node.content).toString('base64url'),
    };
  }
  return part;
}

/** First text/plain leaf (or text/html with tags stripped), for snippets and search. */
export function plainText(node: MimeNode): string {
  const leaves: MimeNode[] = [];
  const walk = (n: MimeNode) => {
    if (n.children.length) n.children.forEach(walk);
    else if (!n.filename) leaves.push(n);
  };
  walk(node);
  const plain = leaves.find((leaf) => leaf.mimeType === 'text/plain');
  if (plain) return new TextDecoder().decode(plain.content);
  const html = leaves.find((leaf) => leaf.mimeType === 'text/html');
  return html ? new TextDecoder().decode(html.content).replace(/<[^>]*>/g, ' ') : '';
}

export function findNode(root: MimeNode, partId: string): MimeNode | null {
  if (partId === '') return root;
  let node: MimeNode | undefined = root;
  for (const index of partId.split('.')) {
    node = node?.children[Number(index)];
    if (!node) return null;
  }
  return node ?? null;
}
