// SPDX-License-Identifier: AGPL-3.0-only

// Output handlers. `text` is stored in the run and shown inline; `draft` creates a reply draft
// through the draft engine (`mail.draft.create`, then `mail.draft.save` with the body), issued
// in process as the user with the run's provenance so the draft is marked as written by AI;
// `json` is a parsed answer kept in the run (`json-schema.ts`); `actions` is a model-chosen action
// list on the invoked thread (`automations/steps/actions.ts`); `labels` belongs to the labeling
// pass, so a skill run refuses it.
import type { SkillOutput } from '@cophrase/contracts';
import { idFromUuid, type Id, type IdPrefix } from '@cophrase/ids';
import type { Executor } from '@cophrase/db';
import { plainTextHtml } from '@cophrase/mail';
import { ServerError, type RequestContext } from '@cophrase/server';
import { issueRunCommand } from '../runs/commands.ts';
import { createHash } from 'node:crypto';
import type { SkillProvenance, SkillServices } from './services.ts';

/** A UUIDv8 TypeID from a stable key (a retried run step gets the same id). */
export function stableId<P extends IdPrefix>(prefix: P, key: string): Id<P> {
  const bytes = createHash('sha256').update(`${prefix}:${key}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return idFromUuid(
    prefix,
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
  );
}

/** Output kinds a skill run handles itself. */
export function assertRunnableOutput(
  output: SkillOutput,
): asserts output is Exclude<SkillOutput, 'labels'> {
  if (output === 'labels') {
    throw new ServerError('bad_request', 'Label output runs only in the labeling pass');
  }
}

/**
 * Plain text as the HTML of an AI-written draft: mail's plain-text rendering (escaped, line
 * breaks as `<br>`). A model may ask to send only drafts whose HTML is exactly this rendering
 * of their text (tools/draft-preview.ts).
 */
export function textToHtml(text: string): string {
  return plainTextHtml(text);
}

/** How a run's commands are attributed: a run, or an automation step that started the run. */
export function runProvenance(runId: Id<'run'>, ruleId?: Id<'rul'> | null): SkillProvenance {
  return ruleId
    ? { origin: `automation:${ruleId}`, changeActor: `automation:${ruleId}`, meta: { runId } }
    : { origin: `run:${runId}`, changeActor: `system:${runId}` };
}

export interface CreatedDraft {
  draftId: Id<'drf'>;
  revision: number;
  commandIds: Id<'cmd'>[];
}

function rejected(response: { status: string; error?: { code: string; message: string } }) {
  const error = response.error ?? { code: 'internal', message: 'The draft was not created' };
  return new ServerError(error.code as ServerError['code'], error.message);
}

/**
 * Creates a reply draft holding `text` through the draft engine, both commands issued through
 * the run (`issueRunCommand`: recorded in the run with the thread, refused once the run is
 * cancelled). Command ids are the server's keyed ids from purpose-first parts (`['run', runId,
 * 'draft:create' | 'draft:save']`) and the draft id derives from the create command's id, so a
 * retried run replays instead of creating a second draft and no client can predict either. Call
 * outside any open transaction.
 */
export async function createAiDraft(
  services: Required<Pick<SkillServices, 'runCommand' | 'deriveCommandId'>>,
  db: Executor,
  ctx: RequestContext,
  input: {
    runId: Id<'run'>;
    ruleId?: Id<'rul'> | null;
    parentMessageId: Id<'msg'>;
    threadId?: Id<'thr'> | null;
    text: string;
    /**
     * The run steps' prefix (default `draft`): another draft of the same run, e.g. a proposal's
     * on accept, uses its own (`proposal:<id>:draft`).
     */
    step?: string;
    /** A suggest-mode proposal accepted by the user: the user is the change actor. */
    acceptedByUser?: boolean;
  },
  now: () => Date,
): Promise<CreatedDraft> {
  const run = {
    id: input.runId,
    organizationId: ctx.organizationId,
    userId: ctx.userId,
    ruleId: input.ruleId ?? null,
  };
  const internal = runProvenance(input.runId, input.ruleId);
  const prefix = input.step ?? 'draft';
  const issue = (step: string, type: string, payload: unknown, expectedRevision?: number) =>
    issueRunCommand(
      services,
      db,
      run,
      {
        step,
        type,
        payload,
        threadIds: input.threadId ? [input.threadId] : [],
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        ...(internal.meta ? { meta: internal.meta } : {}),
        // Accepted by the user after its run finished: issued as the user's own change.
        ...(input.acceptedByUser ? { mode: 'user' as const, afterFinish: true } : {}),
        ctx,
      },
      now,
    );
  const createId = await services.deriveCommandId(
    ctx.organizationId,
    'run',
    input.runId,
    `${prefix}:create`,
  );
  const draftId = stableId('drf', `draft:${createId}`);
  const created = await issue(`${prefix}:create`, 'mail.draft.create', {
    id: draftId,
    kind: 'reply',
    parentMessageId: input.parentMessageId,
  });
  if (created.response.status !== 'applied') throw rejected(created.response);
  const revision = (created.response.result as { draft: { revision: number } }).draft.revision;

  const saved = await issue(
    `${prefix}:save`,
    'mail.draft.save',
    {
      id: draftId,
      patch: { body: { doc: null, html: textToHtml(input.text), text: input.text } },
    },
    revision,
  );
  const saveId = saved.response.id;
  if (saved.response.status !== 'applied') throw rejected(saved.response);
  const savedRevision = (saved.response.result as { revision?: number } | undefined)?.revision;
  return { draftId, revision: savedRevision ?? revision + 1, commandIds: [createId, saveId] };
}
