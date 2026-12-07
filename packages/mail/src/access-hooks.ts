// SPDX-License-Identifier: AGPL-3.0-only

// Hooks for mail other members can reach: mailboxes a module delegated to other members of the
// workspace, and threads it opened to people beyond the mailbox's owner. Mail never imports the
// module that uses them; composition registers it, once per process, as with
// `registerIngestHandler`. Without a registration each hook is a no-op and only a mailbox's owner
// reaches its mail.
//
// - Draft write guard: every server-side write to a draft's body (save, AI drafting, templates)
//   asks it first; it may refuse the write (throw a `ServerError`).
// - Send guard: `check` runs inside the send command's transaction when the send is queued; it
//   may lock rows and refuse the send. Undo send calls `restore`.
// - Send authorizer: lets a caller without `send` on a mailbox send one draft of someone else's.
// - Thread scopes: extra scopes a thread's changes are written to besides its mailbox's, so mail
//   writes them a second time under the `thread` scope.
// - Sent handlers: told after a send is stored (who sent which draft), in the same transaction.
// - Delegated mailboxes: mailboxes on which a module granted other members rights. There core's
//   Done and archive are refused (the module decides when a thread is done), snooze stays
//   personal, and drafts stay off the provider's Drafts folder.
import type { Scope } from '@cophrase/contracts';
import type { Executor, Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { RequestContext } from '@cophrase/server';
import type { SentEvent } from './hooks.ts';

/** A draft about to be written. */
export interface DraftWrite {
  ctx: Pick<RequestContext, 'userId' | 'organizationId'>;
  draftId: Id<'drf'>;
  mailboxId: Id<'mbx'>;
  threadId: Id<'thr'> | null;
  /** The provider thread a reply belongs to (null for new mail). */
  providerThreadId: string | null;
  /** Its author. */
  authorId: Id<'usr'>;
  /** Device writing it, when the client said (`X-CoPhrase-Device`). */
  deviceId?: string;
}

export type DraftWriteGuard = (tx: Transaction, write: DraftWrite) => Promise<void>;

/**
 * A send of one draft, as send guards and send authorizers see it, built from the draft row by
 * `sendAttemptOf`. Sent handlers get the same `options` on their event.
 */
export interface SendAttempt {
  ctx: Pick<RequestContext, 'userId' | 'organizationId'>;
  draftId: Id<'drf'>;
  mailboxId: Id<'mbx'>;
  threadId: Id<'thr'> | null;
  /** The provider thread a reply belongs to (null for new mail). */
  providerThreadId: string | null;
  authorId: Id<'usr'>;
  /**
   * The `options` field of the `mail.draft.send` that queued this send, by key, as the client
   * supplied it; a hook reads the keys it knows and ignores the rest. Values are JSON, never
   * secrets, and untrusted: whoever queued the send chose them. Present whenever that command
   * carried options, on every path:
   *
   * - send authorizers and `check`: the options of the command being run (they are stored with
   *   the queued draft in the same transaction);
   * - `restore` (undo send): the options stored when the draft was queued. Undo is the author's
   *   command, so `ctx` is the author while the options are those of whoever queued the send
   *   (another member, when a send authorizer let them);
   * - sent handlers: the stored options of the send that went out, also when a scheduled send
   *   fires later or the send job retried it.
   *
   * No guard runs when a queued send fires or is retried: `check` already ran when it was queued.
   * Queueing a failed draft again ("Send again") is a new `mail.draft.send` whose options replace
   * the stored ones. Absent for sends that carried none (the AI tool, API and MCP clients may
   * send without), so a hook must be able to decide without them.
   */
  options?: Readonly<Record<string, unknown>> | undefined;
}

/** The fields of a draft row a send attempt is built from. */
export interface SendAttemptDraft {
  id: Id<'drf'>;
  mailboxId: Id<'mbx'>;
  userId: Id<'usr'>;
  parentProviderThreadId: string | null;
  sendOptions?: Record<string, unknown> | null;
}

/**
 * The attempt hooks get for `draft`. `options`: `'stored'` reads the draft's stored send options
 * (undo); the command queueing the send passes its own record (or null), before it is stored.
 */
export function sendAttemptOf(
  ctx: Pick<RequestContext, 'userId' | 'organizationId'>,
  draft: SendAttemptDraft,
  source: 'stored' | Readonly<Record<string, unknown>> | null,
): SendAttempt {
  const options = source === 'stored' ? (draft.sendOptions ?? null) : source;
  return {
    ctx: { userId: ctx.userId, organizationId: ctx.organizationId },
    draftId: draft.id,
    mailboxId: draft.mailboxId,
    threadId: null,
    providerThreadId: draft.parentProviderThreadId,
    authorId: draft.userId,
    ...(options ? { options } : {}),
  };
}

export interface SendGuard {
  /** Throw `ServerError` to refuse the send; may lock rows (it runs in the send transaction). */
  check: (tx: Transaction, attempt: SendAttempt) => Promise<void>;
  /**
   * Runs only on undo send (`mail.draft.unsend` of a still-queued draft), in its transaction:
   * give back what `check` took. Nothing calls it when a queued draft is edited, discarded or
   * moved, or when a send fails.
   */
  restore?: (tx: Transaction, attempt: SendAttempt) => Promise<void>;
}

/**
 * True when `attempt.ctx.userId` may send this one draft without `send` on its mailbox. Decide
 * from the server's own records: `attempt.options` are supplied by the caller and untrusted,
 * never the basis for a grant.
 */
export type SendAuthorizer = (tx: Transaction, attempt: SendAttempt) => Promise<boolean>;

/** Scopes besides the mailbox's that a thread's changes are also written to. */
export interface ThreadScopeSource {
  scopesFor: (
    db: Executor,
    organizationId: Id<'org'>,
    threadIds: readonly Id<'thr'>[],
  ) => Promise<ReadonlyMap<Id<'thr'>, readonly Scope[]>>;
}

/** A stored send: `sentBy` queued it; `options` as on `SendAttempt.options`. */
export type SentHandlerEvent = SentEvent & {
  sentBy: Id<'usr'>;
  options?: Readonly<Record<string, unknown>> | undefined;
};

export type SentHandler = (tx: Transaction, event: SentHandlerEvent) => Promise<void>;

// Each registry holds one entry per key: a module loaded by several servers in one process
// (tests) registers once under its key, and the latest registration is the one that runs.
const draftWriteGuards = new Map<unknown, DraftWriteGuard>();
const sendGuards = new Map<unknown, SendGuard>();
const sendAuthorizers = new Map<unknown, SendAuthorizer>();
const threadScopeSources = new Map<unknown, ThreadScopeSource>();
const sentHandlers = new Map<unknown, SentHandler>();

function register<T>(map: Map<unknown, T>, value: T, key: unknown = value): () => void {
  map.set(key, value);
  return () => {
    if (map.get(key) === value) map.delete(key);
  };
}

/** `key`: one guard per key (a module's id); default the guard itself. */
export const registerDraftWriteGuard = (guard: DraftWriteGuard, key?: string) =>
  register(draftWriteGuards, guard, key);
export const registerSendGuard = (guard: SendGuard, key?: string) =>
  register(sendGuards, guard, key);
export const registerSendAuthorizer = (authorizer: SendAuthorizer, key?: string) =>
  register(sendAuthorizers, authorizer, key);
export const registerThreadScopes = (source: ThreadScopeSource, key?: string) =>
  register(threadScopeSources, source, key);
/** Unlike ingest handlers these run without a savepoint: a failure fails the send's store. */
export const registerSentHandler = (handler: SentHandler, key?: string) =>
  register(sentHandlers, handler, key);

/**
 * Besides the owner, who is told about a mailbox's write-back failures: the other members who
 * `administer` it.
 */
export type MailboxAdminSource = (
  db: Executor,
  organizationId: Id<'org'>,
  mailboxId: Id<'mbx'>,
) => Promise<readonly Id<'usr'>[]>;
const mailboxAdminSources = new Map<unknown, MailboxAdminSource>();
export const registerMailboxAdmins = (source: MailboxAdminSource, key?: string) =>
  register(mailboxAdminSources, source, key);

/** Who administers `mailboxId` besides its owner (empty without a registered source). */
export async function mailboxAdmins(
  db: Executor,
  organizationId: Id<'org'>,
  mailboxId: Id<'mbx'>,
): Promise<Id<'usr'>[]> {
  const out = new Set<Id<'usr'>>();
  for (const source of [...mailboxAdminSources.values()]) {
    for (const id of await source(db, organizationId, mailboxId)) out.add(id);
  }
  return [...out];
}

/** Of `mailboxIds`, the delegated ones: a module granted other members rights on them. */
export interface DelegatedMailboxSource {
  delegatedOf: (
    db: Executor,
    organizationId: Id<'org'>,
    mailboxIds: readonly Id<'mbx'>[],
  ) => Promise<ReadonlySet<Id<'mbx'>>>;
  /** Its owner left the workspace and a new owner is awaited (a handover is pending). */
  ownerLeaving?: (
    db: Executor,
    organizationId: Id<'org'>,
    mailboxId: Id<'mbx'>,
  ) => Promise<boolean>;
}
const delegatedMailboxSources = new Map<unknown, DelegatedMailboxSource>();
export const registerDelegatedMailboxes = (source: DelegatedMailboxSource, key?: string) =>
  register(delegatedMailboxSources, source, key);

/** A source says the mailbox's owner left and its handover is pending (never without one). */
export async function mailboxOwnerLeaving(
  db: Executor,
  organizationId: Id<'org'>,
  mailboxId: Id<'mbx'>,
): Promise<boolean> {
  for (const source of [...delegatedMailboxSources.values()]) {
    if (await source.ownerLeaving?.(db, organizationId, mailboxId)) return true;
  }
  return false;
}

/** Of `mailboxIds`, the ones any registered source says are delegated (none without a source). */
export async function delegatedMailboxIds(
  db: Executor,
  organizationId: Id<'org'>,
  mailboxIds: readonly Id<'mbx'>[],
): Promise<Set<Id<'mbx'>>> {
  const out = new Set<Id<'mbx'>>();
  if (mailboxIds.length === 0) return out;
  for (const source of [...delegatedMailboxSources.values()]) {
    for (const id of await source.delegatedOf(db, organizationId, mailboxIds)) out.add(id);
  }
  return out;
}

export async function guardDraftWrite(tx: Transaction, write: DraftWrite): Promise<void> {
  for (const guard of [...draftWriteGuards.values()]) await guard(tx, write);
}

export async function guardSend(tx: Transaction, attempt: SendAttempt): Promise<void> {
  for (const guard of [...sendGuards.values()]) await guard.check(tx, attempt);
}

export async function restoreSend(tx: Transaction, attempt: SendAttempt): Promise<void> {
  for (const guard of [...sendGuards.values()]) await guard.restore?.(tx, attempt);
}

export async function sendAuthorized(tx: Transaction, attempt: SendAttempt): Promise<boolean> {
  for (const authorizer of [...sendAuthorizers.values()])
    if (await authorizer(tx, attempt)) return true;
  return false;
}

/** Extra scopes per thread (none for most threads; empty map without a source). */
export async function extraThreadScopes(
  db: Executor,
  organizationId: Id<'org'>,
  threadIds: readonly Id<'thr'>[],
): Promise<Map<Id<'thr'>, Scope[]>> {
  const out = new Map<Id<'thr'>, Scope[]>();
  if (threadIds.length === 0) return out;
  for (const source of [...threadScopeSources.values()]) {
    for (const [threadId, scopes] of await source.scopesFor(db, organizationId, threadIds)) {
      out.set(threadId, [...(out.get(threadId) ?? []), ...scopes]);
    }
  }
  return out;
}

export async function runSentHandlers(tx: Transaction, event: SentHandlerEvent): Promise<void> {
  for (const handler of [...sentHandlers.values()]) await handler(tx, event);
}
