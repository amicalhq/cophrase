// SPDX-License-Identifier: AGPL-3.0-only

// Grants modules add to mail access, and the audit hook. Core grants a mailbox's owner every
// right on it; nothing else reaches anyone else's mail. A module adds grants for other members
// through `ServerModule.mailboxAccess` (mailbox-wide) and `threadAccess` (one thread of a
// mailbox), which the mail module merges into its one access rule. Audit events go to every
// loaded module's `auditSink`; without one, `audit` does nothing.
//
// The server installs its modules here when it starts and removes them when it closes, so code
// deep in a module (which has only a context and an executor) reaches them without a reference to
// the server. Several servers in one process (tests) each install theirs; hooks are looked up by
// module, and a module installed by two servers runs once.
import { AuditEvent, type MailboxRight } from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import type { z } from 'zod';
import type { Id } from '@cophrase/ids';
import type { HomeHandover, MailboxOwnerChange } from './lifecycle.ts';
import type { RequestContext, ServerModule } from './module.ts';

/** Who access is resolved for. */
export type AccessContext = Pick<RequestContext, 'userId' | 'organizationId' | 'role'>;

/** Rights on a whole mailbox of the caller's workspace. */
export interface MailboxGrant {
  mailboxId: Id<'mbx'>;
  rights: readonly MailboxRight[];
}

/** Rights on one thread of a mailbox: its messages, drafts and attachments, nothing else. */
export interface ThreadGrant {
  mailboxId: Id<'mbx'>;
  threadId: Id<'thr'>;
  rights: readonly MailboxRight[];
}

/** An audit event as a sink receives it, after defaults. */
export interface AuditRecord {
  organizationId: Id<'org'>;
  action: AuditEvent['action'];
  actor: string;
  targetType: string;
  targetId: string;
  changes: Readonly<Record<string, string | number | boolean | null>>;
  clientAddress: string | null;
  userAgent: string | null;
  at: Date;
}

const installed = new Map<ServerModule, number>();

/** Called by the server at start; returns the removal for its close. */
export function installModuleAccess(modules: readonly ServerModule[]): () => void {
  const relevant = modules.filter(
    (module) =>
      module.mailboxAccess ||
      module.threadAccess ||
      module.auditSink ||
      module.dataLifecycle?.mailboxOwnerChanged ||
      module.dataLifecycle?.homeHandedOver,
  );
  for (const module of relevant) installed.set(module, (installed.get(module) ?? 0) + 1);
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    for (const module of relevant) {
      const count = (installed.get(module) ?? 1) - 1;
      if (count <= 0) installed.delete(module);
      else installed.set(module, count);
    }
  };
}

/** Mailbox-wide grants every installed module makes to the caller. */
export async function moduleMailboxGrants(
  ctx: AccessContext,
  db: Executor,
): Promise<MailboxGrant[]> {
  const grants: MailboxGrant[] = [];
  for (const module of [...installed.keys()]) {
    if (module.mailboxAccess) grants.push(...(await module.mailboxAccess(ctx, db)));
  }
  return grants;
}

/** Thread grants every installed module makes to the caller. */
export async function moduleThreadGrants(ctx: AccessContext, db: Executor): Promise<ThreadGrant[]> {
  const grants: ThreadGrant[] = [];
  for (const module of [...installed.keys()]) {
    if (module.threadAccess) grants.push(...(await module.threadAccess(ctx, db)));
  }
  return grants;
}

/** Tells every installed module a mailbox changed hands, in the transfer's transaction. */
export async function moduleMailboxOwnerChanged(
  tx: Executor,
  change: MailboxOwnerChange,
): Promise<void> {
  for (const module of [...installed.keys()]) {
    await module.dataLifecycle?.mailboxOwnerChanged?.(tx, change);
  }
}

/** Tells every installed module a home was handed over, in the handover's transaction. */
export async function moduleHomeHandedOver(tx: Executor, change: HomeHandover): Promise<void> {
  for (const module of [...installed.keys()]) {
    await module.dataLifecycle?.homeHandedOver?.(tx, change);
  }
}

const COARSE_V4 = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/;

/** A client address reduced to its `/24` (IPv4) or `/48` (IPv6), as audit records keep it. */
export function coarseClientAddress(address: string | null | undefined): string | null {
  if (!address) return null;
  const v4 = COARSE_V4.exec(address.replace(/^::ffff:/, ''));
  if (v4) return `${v4[1]}.0/24`;
  if (address.includes(':')) {
    const groups = address.split('::')[0]!.split(':').filter(Boolean).slice(0, 3);
    return `${groups.join(':')}::/48`;
  }
  return null;
}

/**
 * Records an audit event inside `tx` (a command, a route, a job, a webhook): every installed
 * module's `auditSink` writes it. A failing sink fails the transaction, so an audited change
 * never commits without its record. No sink: the event is checked, then nothing is kept.
 */
export async function audit(
  tx: Executor,
  event: z.input<typeof AuditEvent>,
  at = new Date(),
): Promise<void> {
  // Parsed first, so a malformed event fails whether or not a sink is installed, and a record
  // never holds free text a caller slipped in.
  const record: AuditRecord = { ...AuditEvent.parse(event), at };
  const sinks = [...installed.keys()].filter((module) => module.auditSink);
  if (sinks.length === 0) return;
  for (const module of sinks) await module.auditSink!(tx, record);
}
