// SPDX-License-Identifier: AGPL-3.0-only

// What extraction may read, and nothing else: the user's own words. Two sources.
//
// - Sent mail: messages in the Sent folder of the user's own personal mailboxes, reduced to the
//   user's own words (quoted history and forwarded sections cut, see own-words.ts). Forwards are
//   skipped whole. Inbound mail is never read: the query cannot return a message that is not in
//   a Sent folder, and a message a colleague wrote from a shared address is not the user's. A
//   Sent message is the user's when one of these holds:
//   - it was sent through this app (a sent draft of the mailbox names its provider message id),
//     from the mailbox's address or one of its verified send-as aliases;
//   - the mailbox is Gmail and it is from the mailbox's address or a verified alias: Gmail's
//     Sent is a system label applied only to mail the account sent, and its Sent copies carry
//     no Authentication-Results, so they are stored with `fromAuthenticated` false;
//   - it is from the mailbox's own address and its From did not fail authentication (IMAP and
//     Microsoft, where server rules can file any message into Sent).
// - Chat: the user's own turns of one chat run (never the assistant's turns, never the context
//   block the run was given, which holds mail).
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { drafts, mailboxes, messages, sendAsAliases } from '@cophrase/mail/schema';
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { estimateTokens, truncateToTokens } from '../runtime/budget.ts';
import type { RunRow } from '../runs/steps.ts';
import { notInSpamOrTrash, withBodies } from '../skills/loaders/builder.ts';
import { ownWords, ownWordsFromText } from './own-words.ts';

type Owner = { organizationId: ScopeOrganizationId; userId: Id<'usr'> };

/** Sent messages read for a style. */
export const STYLE_MESSAGES = 50;
/** Total tokens of the user's words a style extraction reads (`AI_LIMITS` has no such ceiling). */
export const STYLE_TOKENS = 24_000;
/** One sent message is cut to this many tokens. */
const STYLE_MESSAGE_TOKENS = 1_500;
/** Shorter than this has no style to learn from. */
const MIN_WORDS_CHARS = 20;

export interface OwnWords {
  /** The words as numbered blocks, ready for the prompt. */
  text: string;
  /** How many messages or turns they came from. */
  count: number;
}

const FORWARD_SUBJECT = /^\s*(fwd?|tr|wg)\s*:/i;

const fromEmail = sql`lower(${messages.addresses} -> 'from' ->> 'email')`;

/** From the mailbox's own address. */
const fromMailboxAddress = sql`${fromEmail} = lower(${mailboxes.address})`;

/** From the mailbox's own address or one of its verified send-as aliases. */
function fromOwnIdentity(owner: Owner) {
  return or(
    fromMailboxAddress,
    sql`exists (select 1 from ${sendAsAliases}
      where ${sendAsAliases.organizationId} = ${owner.organizationId}
        and ${sendAsAliases.mailboxId} = ${mailboxes.id}
        and ${sendAsAliases.verified}
        and lower(${sendAsAliases.address}) = ${fromEmail})`,
  );
}

/**
 * Sent through this app: a sent draft of the mailbox names the message by the id the provider
 * assigned at send time. Never by Message-ID: a sender chooses that, so a copied one would let
 * someone else's message (filed in Sent by a server rule) pass as the user's.
 */
function sentThroughApp(owner: Owner) {
  return sql`exists (select 1 from ${drafts}
    where ${drafts.organizationId} = ${owner.organizationId}
      and ${drafts.userId} = ${owner.userId}
      and ${drafts.mailboxId} = ${messages.mailboxId}
      and ${drafts.state} = 'sent'
      and ${drafts.sentProviderMessageId} = ${messages.providerMessageId})`;
}

/** The user's own words from their last sent messages, newest first, within `STYLE_TOKENS`. */
export async function sentMailWords(db: Executor, owner: Owner): Promise<OwnWords> {
  const rows = await db
    .select({ message: messages })
    .from(messages)
    .innerJoin(mailboxes, eq(mailboxes.id, messages.mailboxId))
    .where(
      and(
        eq(messages.organizationId, owner.organizationId),
        eq(mailboxes.organizationId, owner.organizationId),
        eq(mailboxes.ownerType, 'user'),
        eq(mailboxes.ownerUserId, owner.userId),
        isNull(messages.deletedAt),
        eq(messages.draft, false),
        // Filed in the mailbox's Sent folder.
        sql`exists (select 1 from mail.message_labels ml join mail.labels l on l.id = ml.label_id
          where ml.message_id = ${messages.id} and l.system_id = 'sent')`,
        // And the user's (see the file comment).
        or(
          and(fromOwnIdentity(owner), sentThroughApp(owner)),
          and(eq(mailboxes.provider, 'gmail'), fromOwnIdentity(owner)),
          and(fromMailboxAddress, sql`${messages.fromAuthenticated} is distinct from false`),
        ),
        notInSpamOrTrash(),
      ),
    )
    // A few more than needed: forwards and empty ones are dropped below.
    .orderBy(desc(messages.internalDate), desc(messages.id))
    .limit(STYLE_MESSAGES * 2);
  const withBody = await withBodies(
    db,
    owner.organizationId,
    rows.map((row) => row.message),
  );
  const blocks: string[] = [];
  let tokens = 0;
  for (const { message, html, text } of withBody) {
    if (blocks.length >= STYLE_MESSAGES) break;
    if (FORWARD_SUBJECT.test(message.subject)) continue;
    const words = ownWords({ text, html }).trim();
    if (words.length < MIN_WORDS_CHARS) continue;
    const block = truncateToTokens(words, STYLE_MESSAGE_TOKENS);
    const cost = estimateTokens(block) + 8;
    if (tokens + cost > STYLE_TOKENS) break;
    tokens += cost;
    blocks.push(`Sent message ${blocks.length + 1}:\n${block}`);
  }
  return { text: blocks.join('\n\n'), count: blocks.length };
}

/** The literal opening of the context turn a chat run is given (`skills/ask.ts`). */
const CONTEXT_TURN = 'Context for this conversation:';

/** Tokens of the user's own turns an extraction reads. */
const CHAT_TOKENS = 6_000;
const CHAT_TURN_TOKENS = 2_000;

interface ChatStep {
  kind: 'chat';
  turns?: unknown;
}

function turnText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) =>
      part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
        ? ((part as { text?: string }).text ?? '')
        : '',
    )
    .join('\n');
}

/**
 * The user's own turns of a chat run, with quoted and forwarded text cut like sent mail. Null
 * when the run has no chat conversation (it is not a chat run, or none was recorded).
 */
export function chatTurnWords(run: Pick<RunRow, 'steps'>): OwnWords | null {
  const step = (run.steps as { kind: string }[]).find(
    (candidate): candidate is ChatStep => candidate.kind === 'chat',
  );
  if (!step || !Array.isArray(step.turns)) return null;
  const blocks: string[] = [];
  let tokens = 0;
  for (const turn of step.turns as { role?: unknown; content?: unknown }[]) {
    if (!turn || turn.role !== 'user') continue;
    const raw = turnText(turn.content);
    if (raw.startsWith(CONTEXT_TURN)) continue;
    const words = ownWordsFromText(raw).trim();
    if (!words) continue;
    const block = truncateToTokens(words, CHAT_TURN_TOKENS);
    const cost = estimateTokens(block) + 8;
    if (tokens + cost > CHAT_TOKENS) break;
    tokens += cost;
    blocks.push(`User turn ${blocks.length + 1}:\n${block}`);
  }
  return { text: blocks.join('\n\n'), count: blocks.length };
}
