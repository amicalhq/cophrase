// SPDX-License-Identifier: Apache-2.0

// Audit records: what an audited change hands the server's `audit(tx, event)`, which passes the
// record to every loaded module's `auditSink` inside the same transaction. Without a sink nothing
// is kept. Records carry ids and enum values; an address only where it identifies the target;
// never mail content or secrets.
import { idSchema } from '@cophrase/ids';
import { z } from 'zod';

/**
 * An audited action: lowercase snake_case segments joined by dots (`board.archived`). Each module
 * names the actions it records; a reader shows an action it does not know as it is.
 */
export type AuditAction = `${string}.${string}`;
export const AUDIT_ACTION_FORMAT = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
export const AuditAction = z.custom<AuditAction>(
  (value) => typeof value === 'string' && AUDIT_ACTION_FORMAT.test(value),
  { message: 'Expected a dotted audit action' },
);

/** Who did it: a person, a token acting for one, or the system. */
export const AuditActor = z.string().regex(/^(user:usr|token:key|system)[A-Za-z0-9_:-]*$/);
export type AuditActor = z.infer<typeof AuditActor>;

/** A changed field's value: ids, enum values, numbers, booleans; never free text. */
export const AuditValue = z.union([z.string().max(320), z.number(), z.boolean(), z.null()]);
export type AuditValue = z.infer<typeof AuditValue>;

/** What an audited change hands `audit(tx, event)` in the server. */
export const AuditEvent = z.object({
  organizationId: idSchema('org'),
  action: AuditAction,
  actor: AuditActor,
  targetType: z.string().regex(/^[a-z_]{1,40}$/),
  targetId: z.string().max(320),
  changes: z.record(z.string(), AuditValue).default({}),
  /** Coarse client address (`/24` or `/48`) and agent, for actions from a request. */
  clientAddress: z.string().max(64).nullable().default(null),
  userAgent: z.string().max(256).nullable().default(null),
});
export type AuditEvent = z.input<typeof AuditEvent>;
