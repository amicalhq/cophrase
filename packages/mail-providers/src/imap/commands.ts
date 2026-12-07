// SPDX-License-Identifier: AGPL-3.0-only

// The four IMAP commands that change a mailbox, sent verbatim. ImapFlow's helpers are not used
// for them on purpose: `messageDelete` (and `messageMove` without MOVE) fall back to a bare
// `EXPUNGE` when UIDPLUS is missing, which removes every `\Deleted` message in the folder,
// including other clients' mail; and they swallow server errors into `false`. Here each command
// is exactly what is sent, a refusal throws, and the only expunge there is takes a UID set.
//
// Every function expects the folder to be selected read-write by the caller (a mailbox lock).
import type { ImapFlow } from 'imapflow';
import { encodePath, normalizePath } from 'imapflow/lib/tools.js';
import { ProviderError } from '../adapter.ts';
import { decodeUidSet, encodeUidSet } from './cursor.ts';

interface Attribute {
  type?: string;
  value?: unknown;
  section?: Attribute[];
}

interface ParsedResponse {
  /** The status of a tagged response: `OK`, `NO` or `BAD`. */
  command?: string;
  attributes?: Array<Attribute | Attribute[]>;
}

interface ExecResult {
  response: ParsedResponse;
  next(): void;
}

type UntaggedHandler = (untagged: ParsedResponse) => void | Promise<void>;

/** ImapFlow's command primitive (internal there, stable across 1.x and 2.x). */
interface ExecClient {
  exec(
    command: string,
    attributes: unknown[],
    options?: { untagged?: Record<string, UntaggedHandler> },
  ): Promise<ExecResult>;
}

/** The response code (`[CODE args]`) of a tagged or untagged response, upper-cased, with args. */
function responseCode(response: ParsedResponse | undefined): { code: string; args: string[] } {
  const first = response?.attributes?.[0];
  const section = first && !Array.isArray(first) ? first.section : undefined;
  if (!section?.length) return { code: '', args: [] };
  const [head, ...rest] = section;
  const code = typeof head?.value === 'string' ? head.value.toUpperCase() : '';
  return { code, args: rest.map((a) => (typeof a?.value === 'string' ? a.value : '')) };
}

/** Maps a refused command onto a ProviderError (TRYCREATE: the destination does not exist). */
function refused(error: unknown, command: string): ProviderError {
  if (error instanceof ProviderError) return error;
  const shape = (error ?? {}) as { responseStatus?: unknown; response?: unknown };
  const { code } = responseCode(
    shape.response && typeof shape.response === 'object' ? shape.response : undefined,
  );
  if (code === 'TRYCREATE' || code === 'NONEXISTENT')
    return new ProviderError('missing_target', `IMAP ${command}: destination folder not found`);
  // Some of the named messages were expunged meanwhile (RFC 9051 EXPUNGEISSUED): transient, so
  // the caller retries and re-verifies every UID first.
  if (code === 'EXPUNGEISSUED')
    return new ProviderError('provider', `IMAP ${command}: messages expunged meanwhile`);
  if (shape.responseStatus === 'NO' || shape.responseStatus === 'BAD')
    return new ProviderError('provider', `IMAP ${command} refused`);
  // Not a server answer (socket, closed connection): rethrown for the connection to classify.
  throw error;
}

async function exec(
  client: ImapFlow,
  command: string,
  attributes: unknown[],
  untagged?: Record<string, UntaggedHandler>,
): Promise<ParsedResponse> {
  let result: ExecResult;
  try {
    result = await (client as unknown as ExecClient).exec(
      command,
      attributes,
      untagged ? { untagged } : undefined,
    );
  } catch (error) {
    throw refused(error, command);
  }
  // The reader stays parked until next() runs; always release it.
  result.next();
  // Only a tagged OK is success. ImapFlow resolves (rather than rejects) a NO whose text says
  // "Some of the requested messages no longer exist" (Dovecot's `NO [EXPUNGEISSUED]`); treating
  // that as success would let a refused COPY be followed by `\Deleted` + UID EXPUNGE.
  const status = typeof result.response.command === 'string' ? result.response.command : '';
  if (status.toUpperCase() !== 'OK')
    throw refused(
      { responseStatus: status.toUpperCase() || 'NO', response: result.response },
      command,
    );
  return result.response;
}

/** The destination as ImapFlow sends mailbox names (namespace and modified UTF-7 applied). */
function mailbox(client: ImapFlow, path: string): { type: 'ATOM'; value: string } {
  return { type: 'ATOM', value: encodePath(client, normalizePath(client, path)) };
}

function sequence(uids: readonly number[]): { type: 'SEQUENCE'; value: string } {
  if (uids.length === 0) throw new Error('empty UID set');
  return { type: 'SEQUENCE', value: encodeUidSet(uids) };
}

/** `COPYUID <uidvalidity> <src> <dst>` from a response, as source → destination UIDs. */
function copyUid(
  response: ParsedResponse | undefined,
): { uidValidity: string; map: Map<number, number> } | null {
  const { code, args } = responseCode(response);
  if (code !== 'COPYUID' || args.length < 3 || !/^\d+$/.test(args[0]!)) return null;
  const set = /^\d+(:\d+)?(,\d+(:\d+)?)*$/;
  if (!set.test(args[1]!) || !set.test(args[2]!)) return null;
  // RFC 4315: the sets pair up in order, both ascending.
  const source = decodeUidSet(args[1]!).sort((a, b) => a - b);
  const destination = decodeUidSet(args[2]!).sort((a, b) => a - b);
  if (source.length !== destination.length) return null;
  return { uidValidity: args[0]!, map: new Map(source.map((uid, i) => [uid, destination[i]!])) };
}

export interface CopyOutcome {
  /** From COPYUID (UIDPLUS); null when the server did not report one. */
  copyUid: { uidValidity: string; map: Map<number, number> } | null;
}

/**
 * `UID STORE <uids> ±FLAGS.SILENT (<flags>)`, with `UNCHANGEDSINCE` when given (CONDSTORE).
 * Returns the UIDs the server did not change because they were modified since (`MODIFIED`).
 */
export async function uidStore(
  client: ImapFlow,
  uids: readonly number[],
  operation: 'add' | 'remove',
  flags: readonly string[],
  unchangedSince?: string,
): Promise<number[]> {
  const attributes: unknown[] = [sequence(uids)];
  if (unchangedSince !== undefined)
    attributes.push([
      { type: 'ATOM', value: 'UNCHANGEDSINCE' },
      { type: 'ATOM', value: unchangedSince },
    ]);
  attributes.push(
    { type: 'ATOM', value: `${operation === 'add' ? '+' : '-'}FLAGS.SILENT` },
    flags.map((flag) => ({ type: 'ATOM', value: flag })),
  );
  const response = await exec(client, 'UID STORE', attributes);
  const { code, args } = responseCode(response);
  return code === 'MODIFIED' && args[0] ? decodeUidSet(args[0]) : [];
}

/** `UID COPY <uids> <destination>`. */
export async function uidCopy(
  client: ImapFlow,
  uids: readonly number[],
  destination: string,
): Promise<CopyOutcome> {
  const response = await exec(client, 'UID COPY', [sequence(uids), mailbox(client, destination)]);
  return { copyUid: copyUid(response) };
}

/** `UID MOVE <uids> <destination>` (RFC 6851). COPYUID may come untagged or tagged. */
export async function uidMove(
  client: ImapFlow,
  uids: readonly number[],
  destination: string,
): Promise<CopyOutcome> {
  let untaggedCopyUid: CopyOutcome['copyUid'] = null;
  const response = await exec(client, 'UID MOVE', [sequence(uids), mailbox(client, destination)], {
    OK: (untagged) => {
      untaggedCopyUid ??= copyUid(untagged);
    },
  });
  return { copyUid: copyUid(response) ?? untaggedCopyUid };
}

/**
 * `UID EXPUNGE <uids>` (RFC 4315). INVARIANT: this is the only expunge the adapter sends, and it
 * names UIDs; it never removes a `\Deleted` message outside `uids`. Callers pass only UIDs they
 * verified in this selected session and have just flagged `\Deleted` themselves.
 */
export async function uidExpunge(client: ImapFlow, uids: readonly number[]): Promise<void> {
  await exec(client, 'UID EXPUNGE', [sequence(uids)]);
}
