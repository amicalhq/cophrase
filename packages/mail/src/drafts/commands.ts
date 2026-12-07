// SPDX-License-Identifier: AGPL-3.0-only

// Draft commands (`mail.draft.create`, `save`, `discard`), scope `user`, entity `draft`.
//
// - create builds replies and forwards on the server (src/drafts/build.ts) and copies a
//   forward's original attachments into owned blobs (staged in `prepare`, outside the
//   transaction; committed with the row).
// - save needs `expectedRevision`: one below `edited_revision` (the content changed since) is
//   rejected `revision_mismatch` with the current feed row (`details.current`), so the client
//   can keep its text as a copy; bookkeeping revisions never conflict. A non-empty patch
//   unsends a queued draft and returns a failed one to `editing`; an empty patch only asks for
//   the push (`push: 'now'` when the composer closes) and never changes state. Saves are
//   database writes; the provider push is the `mail.drafts` job's (src/drafts/job.ts).
// - discard removes the draft from the feed at once; the push job deletes the provider copy
//   and then the row (a draft never pushed goes at once).
import { organizationScope, idInUse } from '@cophrase/db';
import { aiProvenance } from '../ai-provenance.ts';
import {
  COMPOSE_COMMANDS,
  CreateDraftPayload,
  DEFAULT_MAX_MESSAGE_ATTACHMENT_BYTES,
  DiscardDraftPayload,
  INLINE_IMAGE_TYPES,
  SaveDraftPayload,
  replyFromIdentity,
  type DraftAttachment,
  type DraftDetail,
} from '@cophrase/contracts';
import type { Transaction } from '@cophrase/db';
import { type Id } from '@cophrase/ids';
import {
  ServerError,
  assertTokenScopes,
  defineCommand,
  type CommandContext,
  type CommandDefinition,
  type RequestContext,
} from '@cophrase/server';
import { eq, isNull, or } from 'drizzle-orm';
import { accessibleMailboxes, accessibleThreads, hasMailboxRight } from '../access.ts';
import { guardDraftWrite, delegatedMailboxIds, extraThreadScopes } from '../access-hooks.ts';
import type { ComposeDeps } from '../compose.ts';
import type { MailboxRow } from '../mappers.ts';
import { readableMessage } from '../read.ts';
import { draftAttachments, drafts, mailboxes, signatures, templates, threads } from '../schema.ts';
import {
  commitStagedAttachments,
  discardStaged,
  stageMessageAttachments,
  type StagedAttachment,
} from './attachments.ts';
import {
  allOwnAddresses,
  mailboxAliases,
  newRfcMessageId,
  fromOf,
  ownAddresses,
  prefixedSubject,
  replyRecipients,
  replyReferences,
  resolveFrom,
  sendableIdentities,
  usableAlias,
  type AliasRow,
  type SendableIdentity,
} from './build.ts';
import { loadProviderContent } from './content.ts';
import { leaveProviderCopy, movedColumns, reclaimLeftCopy } from './move.ts';
import {
  draftChange,
  ensureDraftsJobTx,
  isEditable,
  keepsProviderDrafts,
  lockDraft,
  providerContentPending,
  pushDueAt,
  snippetOf,
  type DraftRow,
  draftMirrors,
} from './rows.ts';

type Ctx = Pick<RequestContext, 'userId' | 'organizationId'>;

/**
 * Whether a draft goes to the provider's Drafts folder: where the mailbox keeps provider drafts,
 * never on a delegated mailbox (its drafts are not only the owner's), and on any other mailbox
 * only for the owner's own drafts on a thread no module granted to anyone else.
 */
async function mirrorsDrafts(
  tx: Transaction,
  mailbox: Pick<MailboxRow, 'id' | 'organizationId' | 'capabilities' | 'ownerUserId'>,
  draft: { authorId: Id<'usr'>; threadId: Id<'thr'> | null },
): Promise<boolean> {
  if (!keepsProviderDrafts(mailbox)) return false;
  if (draft.authorId !== mailbox.ownerUserId) return false;
  const delegated = await delegatedMailboxIds(tx, mailbox.organizationId, [mailbox.id]);
  if (delegated.has(mailbox.id)) return false;
  if (!draft.threadId) return true;
  const scopes = await extraThreadScopes(tx, mailbox.organizationId, [draft.threadId]);
  return (scopes.get(draft.threadId)?.length ?? 0) === 0;
}

/**
 * The thread a reply draft belongs to, in its mailbox; null for new mail and forwards, which a
 * thread grant never covers.
 */
async function draftThreadId(
  tx: Transaction,
  ctx: Ctx,
  row: Pick<DraftRow, 'kind' | 'mailboxId' | 'parentProviderThreadId'>,
): Promise<Id<'thr'> | null> {
  if (row.kind !== 'reply' && row.kind !== 'reply_all') return null;
  if (!row.parentProviderThreadId) return null;
  const [thread] = await tx
    .select({ id: threads.id })
    .from(threads)
    .where(
      organizationScope(ctx.organizationId).where(
        threads,
        eq(threads.mailboxId, row.mailboxId),
        eq(threads.providerThreadId, row.parentProviderThreadId),
      ),
    );
  return thread?.id ?? null;
}

async function mailboxRow(
  tx: Transaction,
  ctx: Ctx,
  mailboxId: Id<'mbx'>,
  /** A reply's thread: a `draft` grant on that one thread is enough. */
  threadId?: Id<'thr'> | null,
): Promise<MailboxRow> {
  const readable = await accessibleMailboxes(ctx, tx, { right: 'draft' });
  const onThread =
    threadId != null &&
    (await accessibleThreads(ctx, tx, 'draft')).some(
      (grant) => grant.threadId === threadId && grant.mailboxId === mailboxId,
    );
  if (!onThread && !readable.some((mailbox) => mailbox.id === mailboxId)) {
    throw new ServerError('not_found', 'Mailbox not found', { mailboxId });
  }
  const [row] = await tx
    .select()
    .from(mailboxes)
    .where(organizationScope(ctx.organizationId).where(mailboxes, eq(mailboxes.id, mailboxId)));
  if (!row) throw new ServerError('not_found', 'Mailbox not found', { mailboxId });
  return row;
}

/** The signature an alias picks by default, when it is the user's. */
async function defaultSignature(
  tx: Transaction,
  ctx: Ctx,
  alias: AliasRow | null,
  aliases: readonly AliasRow[],
): Promise<Id<'sig'> | null> {
  const source = alias ?? aliases.find((row) => row.isPrimary) ?? null;
  if (!source?.defaultSignatureId) return null;
  return (await ownSignature(tx, ctx, source.defaultSignatureId))
    ? source.defaultSignatureId
    : null;
}

async function ownSignature(tx: Transaction, ctx: Ctx, id: Id<'sig'>): Promise<boolean> {
  const [row] = await tx
    .select({ id: signatures.id })
    .from(signatures)
    .where(
      organizationScope(ctx.organizationId).where(
        signatures,
        eq(signatures.id, id),
        eq(signatures.userId, ctx.userId),
      ),
    );
  return Boolean(row);
}

/** Plain text of template HTML, for the snippet only. */
function roughText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

/**
 * Stores `list` as the draft's attachments (replacing any): each blob must exist in the
 * organization (`requireForReference`), its stored size and type win over the client's, and
 * inline parts must be images with a unique Content-ID, and no blob is listed twice. The total
 * may exceed the per-message limit only when it does not grow (`existing`: the sizes stored now).
 */
async function storeAttachments(
  tx: Transaction,
  deps: Pick<ComposeDeps, 'options'>,
  ctx: Ctx,
  draft: Pick<DraftRow, 'id'>,
  mailbox: MailboxRow,
  list: readonly DraftAttachment[],
  existing: readonly { size: number }[],
): Promise<void> {
  const blobs = deps.options.blobs;
  if (list.length > 0 && !blobs) {
    throw new ServerError('capability_unavailable', 'Attachments need the blob store');
  }
  if (blobs)
    await blobs.requireForReference(
      tx,
      ctx,
      list.map((file) => file.blobId),
    );
  const records = new Map<string, { size: number; mimeType: string }>();
  for (const file of list) {
    if (records.has(file.blobId)) {
      throw new ServerError('bad_request', 'An attachment is listed twice', {
        blobId: file.blobId,
      });
    }
    const blob = await blobs!.find(tx, ctx.organizationId, file.blobId);
    if (!blob)
      throw new ServerError('not_found', 'Attachment not found', { missing: [file.blobId] });
    records.set(file.blobId, { size: blob.size, mimeType: blob.mimeType });
  }
  const contentIds = new Set<string>();
  for (const file of list) {
    if (!file.inline) continue;
    const record = records.get(file.blobId)!;
    if (!file.contentId) {
      throw new ServerError('bad_request', 'An inline attachment needs a Content-ID');
    }
    if (!(INLINE_IMAGE_TYPES as readonly string[]).includes(record.mimeType)) {
      throw new ServerError('bad_request', 'Inline attachments must be PNG, JPEG, GIF or WebP', {
        blobId: file.blobId,
      });
    }
    if (contentIds.has(file.contentId)) {
      throw new ServerError('bad_request', 'Content-IDs must be unique', {
        contentId: file.contentId,
      });
    }
    contentIds.add(file.contentId);
  }
  // Every listed entry counts, and a save may never grow a draft past the per-message cap
  // (one already over it, a forward of large originals, may only shrink).
  const total = list.reduce((sum, file) => sum + records.get(file.blobId)!.size, 0);
  const existingTotal = existing.reduce((sum, file) => sum + file.size, 0);
  const limit = mailbox.capabilities.maxAttachmentBytes ?? DEFAULT_MAX_MESSAGE_ATTACHMENT_BYTES;
  if (total > limit && total > existingTotal) {
    throw new ServerError('bad_request', 'The attachments are over the message size limit', {
      reason: 'too_large',
      limit,
      total,
    });
  }
  await tx
    .delete(draftAttachments)
    .where(
      organizationScope(ctx.organizationId).where(
        draftAttachments,
        eq(draftAttachments.draftId, draft.id),
      ),
    );
  if (list.length === 0) return;
  await tx.insert(draftAttachments).values(
    organizationScope(ctx.organizationId).rows(
      list.map((file, position) => {
        const record = records.get(file.blobId)!;
        return {
          draftId: draft.id,
          position,
          organizationId: ctx.organizationId,
          blobId: file.blobId,
          filename: file.filename,
          mimeType: record.mimeType,
          size: record.size,
          inline: file.inline,
          contentId: file.inline ? file.contentId : null,
        };
      }),
    ),
  );
}

/** Someone else's reply draft on a delegated mailbox the caller holds `draft` on, locked. */
async function delegatedDraft(
  tx: Transaction,
  ctx: CommandContext,
  draftId: Id<'drf'>,
): Promise<DraftRow | undefined> {
  const row = await lockDraft(tx, { organizationId: ctx.organizationId }, draftId);
  if (!row || !row.parentProviderThreadId) return undefined;
  const delegated = await delegatedMailboxIds(tx, ctx.organizationId, [row.mailboxId]);
  if (delegated.has(row.mailboxId)) {
    return (await hasMailboxRight(ctx, tx, row.mailboxId, 'draft')) ? row : undefined;
  }
  // On a thread granted out of a mailbox that isn't delegated, the people it is granted to write
  // only their own drafts: the owner's drafts stay the owner's (they may see them, and a send
  // authorizer may let them send one, but not change it).
  return undefined;
}

async function recordDraft(ctx: CommandContext, tx: Transaction, row: DraftRow) {
  const change = await draftChange(tx, row);
  ctx.recordChange(change);
  for (const copy of await draftMirrors(tx, row, change)) ctx.recordChange(copy);
  return change.data;
}

/** Queues the provider push after a save: debounced, or at once (`now`) on close. */
async function schedulePush(
  tx: Transaction,
  mailbox: MailboxRow,
  row: DraftRow,
  now: boolean,
  at: number,
) {
  if (!keepsProviderDrafts(mailbox) || row.providerSync !== 'pending') return;
  if (row.discardedAt !== null || !isEditable(row)) return;
  await ensureDraftsJobTx(
    tx,
    mailbox,
    now ? { runAt: new Date(at), now: [row.id] } : { runAt: pushDueAt(row) },
  );
}

interface CreatePrepared {
  messageId: Id<'msg'>;
  staged: StagedAttachment[];
}

export function draftCommands(deps: ComposeDeps): CommandDefinition[] {
  const createDraft = defineCommand({
    type: COMPOSE_COMMANDS.createDraft,
    apiScope: 'compose',
    payload: CreateDraftPayload,
    // A forward's originals are copied before the transaction (provider calls).
    async prepare(ctx, payload): Promise<CreatePrepared | null> {
      // A reply or forward reads the message it answers (headers, quote, attachments), and a
      // template is the user's stored text: a token needs `read` for either, besides `compose`.
      if (payload.parentMessageId || payload.templateId) {
        assertTokenScopes(ctx, ['read'], 'A reply, forward or draft from a template');
      }
      const db = deps.db();
      const blobs = deps.options.blobs;
      if (payload.kind !== 'forward' || !payload.parentMessageId || !db || !blobs) return null;
      const message = await readableMessage(ctx, db, payload.parentMessageId);
      try {
        const { staged } = await stageMessageAttachments(db, deps.options, blobs, message, 'files');
        return { messageId: message.id, staged };
      } catch {
        throw new ServerError('provider_error', 'The forwarded attachments could not be copied', {
          retryable: true,
        });
      }
    },
    async handle(ctx, payload, tx, prepared: CreatePrepared | null): Promise<DraftDetail> {
      try {
        return await create(ctx, payload, tx, prepared);
      } catch (error) {
        if (prepared && deps.options.blobs) {
          await discardStaged(deps.options.blobs, prepared.staged);
        }
        throw error;
      }
    },
  });

  async function create(
    ctx: CommandContext,
    payload: CreateDraftPayload,
    tx: Transaction,
    prepared: CreatePrepared | null,
  ): Promise<DraftDetail> {
    const taken = await idInUse(tx, drafts, payload.id);
    if (taken) throw new ServerError('conflict', 'Draft id unavailable', { id: payload.id });
    const parent = payload.parentMessageId
      ? await readableMessage(ctx, tx, payload.parentMessageId)
      : null;
    let mailboxId: Id<'mbx'>;
    // A reply or forward goes from the user's address the parent was sent to, in whichever
    // account holds it (another account's address moves it there), else from the thread's
    // mailbox. An explicit mailbox wins (a copy kept after an edit elsewhere keeps its own).
    let matched: SendableIdentity | null = null;
    if (payload.mailboxId) {
      mailboxId = payload.mailboxId;
    } else if (parent) {
      const readable = (await accessibleMailboxes(ctx, tx)).map((mailbox) => mailbox.id);
      const identities = await sendableIdentities(tx, ctx.organizationId, readable);
      matched = payload.aliasId
        ? null
        : replyFromIdentity(parent.addresses, parent.mailboxId, identities);
      mailboxId = matched?.mailboxId ?? parent.mailboxId;
    } else {
      // New mail: the caller's own first mailbox, else the first one delegated to them that they
      // may draft in (a member without a mailbox of their own can still write from it).
      const usable = await accessibleMailboxes(ctx, tx, { right: 'draft' });
      const first = usable.find((mailbox) => mailbox.owned) ?? usable[0];
      if (!first) throw new ServerError('not_found', 'No mailbox to send from');
      mailboxId = first.id;
    }
    const mailbox = await mailboxRow(
      tx,
      ctx,
      mailboxId,
      // A thread grant covers replying on that thread, not new mail or forwards from it.
      parent &&
        parent.mailboxId === mailboxId &&
        (payload.kind === 'reply' || payload.kind === 'reply_all')
        ? parent.threadId
        : null,
    );
    const aliases = await mailboxAliases(tx, mailbox);
    const matchedAlias = matched?.aliasId
      ? (aliases.find((alias) => alias.id === matched.aliasId) ?? null)
      : null;
    const resolved = matched
      ? { alias: matchedAlias, from: fromOf(mailbox, matchedAlias) }
      : await resolveFrom(tx, {
          userId: ctx.userId,
          mailbox,
          aliases,
          ...(payload.aliasId ? { requested: payload.aliasId } : {}),
          parent,
        });
    if (!resolved)
      throw new ServerError('not_found', 'Alias not found', { aliasId: payload.aliasId });
    const template = payload.templateId
      ? (
          await tx
            .select()
            .from(templates)
            .where(
              organizationScope(ctx.organizationId).where(
                templates,
                eq(templates.id, payload.templateId),
                or(eq(templates.userId, ctx.userId), eq(templates.visibility, 'organization')),
              ),
            )
        )[0]
      : undefined;
    if (payload.templateId && !template) {
      throw new ServerError('not_found', 'Template not found', { templateId: payload.templateId });
    }

    // Own addresses leave a reply's recipients: every address of every mailbox the user has
    // (primary addresses and all identities, verified or not), so reply all never copies the
    // user's other accounts. A reply to own mail keeps the note-to-self rule (`replyRecipients`).
    const own = ownAddresses(mailbox, aliases);
    if (parent) {
      const readable = (await accessibleMailboxes(ctx, tx)).map((entry) => entry.id);
      for (const address of await allOwnAddresses(tx, ctx.organizationId, readable)) {
        own.add(address);
      }
    }
    let addresses = { to: payload.to ?? [], cc: [], bcc: [] } as DraftRow['addresses'];
    let subject = template?.subject ?? '';
    if (parent && (payload.kind === 'reply' || payload.kind === 'reply_all')) {
      addresses = replyRecipients(payload.kind, parent, own);
      subject = prefixedSubject('reply', parent.subject);
    } else if (parent && payload.kind === 'forward') {
      addresses = { to: [], cc: [], bcc: [] };
      subject = prefixedSubject('forward', parent.subject);
    }
    const now = deps.now();
    const ai = aiProvenance(ctx);
    const html = template?.html ?? '';
    const values: typeof drafts.$inferInsert = {
      id: payload.id,
      organizationId: ctx.organizationId,
      userId: ctx.userId,
      mailboxId: mailbox.id,
      kind: payload.kind,
      aliasId: resolved.alias?.id ?? null,
      fromAddress: resolved.from,
      addresses,
      subject,
      snippet: snippetOf(roughText(html)),
      bodyDoc: template?.doc ?? null,
      bodyHtml: html,
      bodyText: '',
      rfcMessageId: newRfcMessageId(resolved.from.email, mailbox.address, now),
      signatureId: await defaultSignature(tx, ctx, resolved.alias, aliases),
      providerSync: (await mirrorsDrafts(tx, mailbox, {
        authorId: ctx.userId,
        threadId: parent && parent.mailboxId === mailbox.id ? parent.threadId : null,
      }))
        ? 'pending'
        : 'local_only',
      // Issued in process by an AI run or an automation (never from HTTP): an AI draft, with the
      // run that wrote it.
      createdBy: ai ? 'ai' : template ? 'template' : 'user',
      aiRunId: ai?.runId ?? null,
      revision: 1,
      editedRevision: 1,
      createdAt: new Date(now),
      updatedAt: new Date(now),
    };
    if (parent) {
      Object.assign(values, {
        parentMailboxId: parent.mailboxId,
        parentProviderMessageId: parent.providerMessageId,
        parentProviderThreadId: parent.providerThreadId,
        quoteMailboxId: parent.mailboxId,
        quoteProviderMessageId: parent.providerMessageId,
        quoteProviderThreadId: parent.providerThreadId,
        quoteMode: 'collapsed',
        inReplyTo: parent.rfcMessageId,
        references: replyReferences(parent),
      });
    }
    await tx.insert(drafts).values(organizationScope(ctx).values(values));
    const templateFiles = Array.isArray(template?.attachments)
      ? (template.attachments as DraftAttachment[])
      : [];
    if (templateFiles.length > 0) {
      await storeAttachments(tx, deps, ctx, { id: payload.id }, mailbox, templateFiles, []);
    }
    if (prepared && prepared.messageId === parent?.id && deps.options.blobs) {
      await commitStagedAttachments(
        tx,
        deps.options.blobs,
        ctx,
        payload.id,
        prepared.staged,
        templateFiles.length,
      );
    }
    const [row] = await tx
      .select()
      .from(drafts)
      .where(organizationScope(ctx).where(drafts, eq(drafts.id, payload.id)));
    const draft = await recordDraft(ctx, tx, row!);
    await schedulePush(tx, mailbox, row!, false, now);
    return {
      draft,
      body: { doc: (row!.bodyDoc as Record<string, unknown> | null) ?? null, html, text: '' },
    };
  }

  const saveDraft = defineCommand({
    type: COMPOSE_COMMANDS.saveDraft,
    apiScope: 'compose',
    payload: SaveDraftPayload,
    supportsExpectedRevision: true,
    // An adopted draft whose body has not loaded loads it first, so a save never pushes an
    // empty body over the provider's (provider calls stay outside the transaction).
    async prepare(ctx, payload): Promise<null> {
      const db = deps.db();
      if (!db) return null;
      const [row] = await db
        .select()
        .from(drafts)
        .where(
          organizationScope(ctx.organizationId).where(
            drafts,
            eq(drafts.id, payload.id),
            eq(drafts.userId, ctx.userId),
            isNull(drafts.discardedAt),
          ),
        );
      if (row && providerContentPending(row)) await loadProviderContent(db, deps.options, row);
      return null;
    },
    async handle(ctx, payload, tx) {
      if (ctx.expectedRevision === undefined) {
        throw new ServerError('bad_request', 'mail.draft.save needs expectedRevision');
      }
      // The author's own draft, or a reply draft on a delegated mailbox the caller may draft in
      // (a registered draft write guard below may still refuse the write).
      const row =
        (await lockDraft(tx, ctx, payload.id)) ?? (await delegatedDraft(tx, ctx, payload.id));
      if (!row || row.discardedAt !== null) {
        throw new ServerError('not_found', 'Draft not found', { id: payload.id });
      }
      // A calendar reply (iMIP) is the server's message: never edited in the composer.
      if (row.icalEvent) {
        throw new ServerError('conflict', 'A calendar reply cannot be edited', {
          id: payload.id,
          reason: 'calendar_reply',
        });
      }
      // A registered draft write guard may refuse it (none without a module that registers one).
      await guardDraftWrite(tx, {
        ctx,
        draftId: row.id,
        mailboxId: row.mailboxId,
        threadId: null,
        providerThreadId: row.parentProviderThreadId,
        authorId: row.userId,
      });
      // Stale only when the content changed after the client's revision: bookkeeping bumps
      // (provider saves, links) never fork the composer's text.
      if (ctx.expectedRevision < row.editedRevision || ctx.expectedRevision > row.revision) {
        const current = (await draftChange(tx, row)).data;
        throw new ServerError('revision_mismatch', 'The draft was changed elsewhere', {
          id: payload.id,
          expectedRevision: ctx.expectedRevision,
          currentRevision: row.revision,
          current,
        });
      }
      const patch = payload.patch;
      // From switched to another account's address: the draft moves there (move.ts). Every
      // rule below then applies to the new mailbox: identities, provider sync, and its
      // attachment limit, checked in full on a move (below) even when attachments are unchanged.
      const moving = patch.mailboxId !== undefined && patch.mailboxId !== row.mailboxId;
      const mailbox = moving
        ? await mailboxRow(tx, ctx, patch.mailboxId!)
        : // A reply on a thread granted to the caller: its thread grant covers the edit.
          await mailboxRow(tx, ctx, row.mailboxId, await draftThreadId(tx, ctx, row));
      if (moving) {
        // A draft never crosses between a delegated mailbox and one that isn't: it would carry a
        // draft others may edit into someone's own account, or a personal one into others' view.
        const delegated = await delegatedMailboxIds(tx, ctx.organizationId, [
          row.mailboxId,
          mailbox.id,
        ]);
        if (delegated.has(row.mailboxId) !== delegated.has(mailbox.id)) {
          throw new ServerError('conflict', 'This draft can’t be moved to that mailbox.', {
            reason: 'move_across_owner',
            id: payload.id,
          });
        }
      }
      const empty = Object.values(patch).every((value) => value === undefined);
      if (empty) {
        // Closing the composer: push what is saved; never unsends or changes anything.
        await schedulePush(tx, mailbox, row, payload.push === 'now', deps.now());
        return (await draftChange(tx, row)).data;
      }
      if (row.state === 'sending' || row.state === 'sent') {
        throw new ServerError('conflict', 'The draft is being sent or was sent', {
          id: payload.id,
          state: row.state,
        });
      }
      if (
        providerContentPending(row) &&
        !(patch.body !== undefined && patch.attachments !== undefined)
      ) {
        throw new ServerError('conflict', 'The draft is still loading from the provider', {
          id: payload.id,
          retryable: true,
        });
      }
      const set: Partial<typeof drafts.$inferInsert> = {};
      const at = deps.now();
      if (patch.aliasId !== undefined || moving) {
        const aliases = await mailboxAliases(tx, mailbox);
        let alias: AliasRow | null;
        if (patch.aliasId === undefined) {
          // Moved without naming an identity: the new mailbox's default From.
          alias = (await resolveFrom(tx, { userId: ctx.userId, mailbox, aliases }))?.alias ?? null;
        } else {
          alias = patch.aliasId
            ? (aliases.find((entry) => entry.id === patch.aliasId && usableAlias(entry)) ?? null)
            : null;
          if (patch.aliasId && !alias) {
            throw new ServerError('not_found', 'Alias not found', { aliasId: patch.aliasId });
          }
        }
        set.aliasId = alias?.id ?? null;
        set.fromAddress = fromOf(mailbox, alias);
      }
      if (moving) {
        Object.assign(set, movedColumns(mailbox, set.fromAddress!, at));
        // Moved back before the move was confirmed: take the copy still held there back.
        const reclaimed = await reclaimLeftCopy(tx, row, mailbox);
        if (reclaimed) Object.assign(set, reclaimed);
      }
      if (patch.to || patch.cc || patch.bcc) {
        set.addresses = {
          to: patch.to ?? row.addresses.to,
          cc: patch.cc ?? row.addresses.cc,
          bcc: patch.bcc ?? row.addresses.bcc,
        };
      }
      if (patch.subject !== undefined) set.subject = patch.subject;
      if (patch.body) {
        set.bodyDoc = patch.body.doc;
        set.bodyHtml = patch.body.html;
        set.bodyText = patch.body.text;
        set.snippet = snippetOf(patch.body.text);
      }
      if (patch.signatureId !== undefined) {
        if (patch.signatureId && !(await ownSignature(tx, ctx, patch.signatureId))) {
          throw new ServerError('not_found', 'Signature not found', {
            signatureId: patch.signatureId,
          });
        }
        set.signatureId = patch.signatureId;
      }
      if (patch.quoteMode !== undefined && row.quoteMode !== null) set.quoteMode = patch.quoteMode;
      const existing = await tx
        .select({ size: draftAttachments.size })
        .from(draftAttachments)
        .where(
          organizationScope(ctx.organizationId).where(
            draftAttachments,
            eq(draftAttachments.draftId, row.id),
          ),
        );
      if (patch.attachments) {
        // A move grants no "may only shrink" allowance: the new mailbox's limit applies.
        await storeAttachments(
          tx,
          deps,
          ctx,
          row,
          mailbox,
          patch.attachments,
          moving ? [] : existing,
        );
      } else if (moving) {
        // Refused here rather than by the new provider later, which would keep the draft local
        // and let the old copy go: the draft would have no provider copy at all.
        const total = existing.reduce((sum, file) => sum + file.size, 0);
        const limit =
          mailbox.capabilities.maxAttachmentBytes ?? DEFAULT_MAX_MESSAGE_ATTACHMENT_BYTES;
        if (total > limit) {
          throw new ServerError('bad_request', 'The attachments are over the message size limit', {
            reason: 'too_large',
            limit,
            total,
          });
        }
      }
      // Editing a queued draft unsends it (the send claim's compare-and-set then loses);
      // editing a failed one returns it to editing with the failure cleared.
      if (row.state === 'queued' || row.state === 'failed') {
        Object.assign(set, {
          state: 'editing',
          sendAt: null,
          scheduled: false,
          failureCode: null,
          failedAt: null,
          retryAt: null,
          lastErrorCode: null,
          sendAttempts: 0,
          sendOptions: null,
        });
      }
      const [updated] = await tx
        .update(drafts)
        .set({
          ...set,
          // Every edit waits for its push, also on a draft whose provider copy was deleted
          // elsewhere (`local_only`): editing it again makes it a provider draft again.
          providerSync: (await mirrorsDrafts(tx, mailbox, {
            authorId: row.userId,
            threadId: await draftThreadId(tx, ctx, { ...row, mailboxId: mailbox.id }),
          }))
            ? 'pending'
            : 'local_only',
          notice: null,
          noticeCode: null,
          revision: row.revision + 1,
          editedRevision: row.revision + 1,
          updatedAt: new Date(at),
        })
        .where(organizationScope(ctx).where(drafts, eq(drafts.id, row.id)))
        .returning();
      // After the update, which released the old provider link (one row per provider draft).
      if (moving) await leaveProviderCopy(tx, row, at);
      const draft = await recordDraft(ctx, tx, updated!);
      await schedulePush(tx, mailbox, updated!, payload.push === 'now', at);
      return draft;
    },
  });

  const discardDraft = defineCommand({
    type: COMPOSE_COMMANDS.discardDraft,
    apiScope: 'compose',
    payload: DiscardDraftPayload,
    async handle(ctx, payload, tx) {
      const row = await lockDraft(tx, ctx, payload.id);
      if (!row || row.discardedAt !== null) {
        throw new ServerError('not_found', 'Draft not found', { id: payload.id });
      }
      if (row.state === 'sending') {
        throw new ServerError('conflict', 'The draft is being sent', { id: payload.id });
      }
      const removal = {
        scopeType: 'user' as const,
        scopeId: row.userId,
        entity: 'draft',
        entityId: row.id,
        op: 'delete' as const,
        revision: row.revision + 1,
      };
      ctx.recordChange(removal);
      for (const copy of await draftMirrors(tx, row, removal)) ctx.recordChange(copy);
      // Never at the provider, and no create in flight: nothing to clean up there.
      if (row.providerDraftId === null && row.saveStartedAt === null) {
        await tx.delete(drafts).where(organizationScope(ctx).where(drafts, eq(drafts.id, row.id)));
        return { id: payload.id };
      }
      // A queued draft is unsent by the discard (the send claim requires `discarded_at` null).
      await tx
        .update(drafts)
        .set({
          discardedAt: new Date(deps.now()),
          ...(row.state === 'queued' ? { state: 'editing' as const, sendAt: null } : {}),
          sendOptions: null,
          revision: row.revision + 1,
          updatedAt: new Date(deps.now()),
        })
        .where(organizationScope(ctx).where(drafts, eq(drafts.id, row.id)));
      const [mailbox] = await tx
        .select()
        .from(mailboxes)
        .where(
          organizationScope(ctx.organizationId).where(mailboxes, eq(mailboxes.id, row.mailboxId)),
        );
      if (mailbox) await ensureDraftsJobTx(tx, mailbox, { runAt: new Date(deps.now()) });
      return { id: payload.id };
    },
  });

  return [createDraft, saveDraft, discardDraft];
}
