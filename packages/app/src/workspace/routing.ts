// SPDX-License-Identifier: AGPL-3.0-only

// Which workspace owns a thread, message, attachment or mailbox, for routing reads, commands and
// blob URLs across workspaces (multi mode). Mailboxes are known from the synced mailbox rows;
// threads, messages and attachments are recorded as lists, searches and thread reads return them.
import { resolveLabelName, type ApiClient } from '@cophrase/client';
import {
  MAIL_COMMANDS,
  foldLabelName,
  type CommandResponse,
  type Label,
  type ThreadDetail,
  type ThreadSummary,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';

type OrgId = Id<'org'>;

/** Most entries kept per kind (threads, messages, attachments, drafts), oldest dropped first. */
const LIMIT = 20_000;

function remember(map: Map<string, OrgId>, key: string, organizationId: OrgId) {
  if (map.get(key) === organizationId) return;
  map.delete(key);
  map.set(key, organizationId);
  if (map.size > LIMIT) map.delete(map.keys().next().value!);
}

export class WorkspaceRegistry {
  readonly #threads = new Map<string, OrgId>();
  /** Threads held open (a reader shows them): never dropped while held, whatever the cap. */
  readonly #held = new Map<string, { organizationId: OrgId; holds: number }>();
  readonly #messages = new Map<string, OrgId>();
  readonly #attachments = new Map<string, OrgId>();
  readonly #drafts = new Map<string, OrgId>();
  /** Mailbox → workspace, from the synced mailbox rows (always current). */
  readonly #mailboxOf: (mailboxId: string) => OrgId | undefined;

  constructor(mailboxOf: (mailboxId: string) => OrgId | undefined) {
    this.#mailboxOf = mailboxOf;
  }

  mailbox(mailboxId: string | undefined | null): OrgId | undefined {
    return mailboxId ? this.#mailboxOf(mailboxId) : undefined;
  }

  thread(threadId: string): OrgId | undefined {
    return this.#held.get(threadId)?.organizationId ?? this.#threads.get(threadId);
  }

  /**
   * Keeps a thread's workspace known while it is open, even once the list's cap drops it or its
   * workspace goes. Returns the release.
   */
  holdThread(threadId: string, organizationId: OrgId): () => void {
    const held = this.#held.get(threadId);
    const entry =
      held && held.organizationId === organizationId ? held : { organizationId, holds: 0 };
    entry.holds++;
    this.#held.set(threadId, entry);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.holds--;
      if (entry.holds === 0 && this.#held.get(threadId) === entry) this.#held.delete(threadId);
    };
  }

  message(messageId: string): OrgId | undefined {
    return this.#messages.get(messageId);
  }

  attachment(attachmentId: string): OrgId | undefined {
    return this.#attachments.get(attachmentId);
  }

  draft(draftId: string): OrgId | undefined {
    return this.#drafts.get(draftId);
  }

  recordThreads(organizationId: OrgId, threads: readonly Pick<ThreadSummary, 'id'>[]) {
    for (const thread of threads) remember(this.#threads, thread.id, organizationId);
  }

  recordDetail(organizationId: OrgId, detail: ThreadDetail) {
    remember(this.#threads, detail.thread.id, organizationId);
    for (const message of detail.messages) {
      remember(this.#messages, message.id, organizationId);
      for (const attachment of message.attachments) {
        remember(this.#attachments, attachment.id, organizationId);
      }
    }
  }

  recordDraft(organizationId: OrgId, draftId: string) {
    remember(this.#drafts, draftId, organizationId);
  }

  /**
   * The workspace a server path belongs to, from the ids in it (attachments, inline images,
   * message bodies, uploads), or undefined when none is known.
   */
  pathOwner(path: string): OrgId | undefined {
    const ids = path.match(/\b(att|msg|thr|drf|mbx)_[0-9a-z]{26}\b/g) ?? [];
    for (const id of ids) {
      const prefix = id.slice(0, 3);
      const owner =
        prefix === 'att'
          ? this.attachment(id)
          : prefix === 'msg'
            ? this.message(id)
            : prefix === 'thr'
              ? this.thread(id)
              : prefix === 'drf'
                ? this.draft(id)
                : this.mailbox(id);
      if (owner) return owner;
    }
    return undefined;
  }
}

/**
 * A thread's workspace when the registry doesn't know it: its row's mailbox's workspace, else the
 * only workspace. Never the only workspace for a thread whose mailbox is gone (its row names a
 * mailbox no workspace has any more): that thread belonged to a workspace that left.
 */
export function fallbackThreadOwner(
  registry: WorkspaceRegistry,
  rowMailboxId: string | undefined,
  workspaces: readonly { organizationId: OrgId }[],
): OrgId | undefined {
  if (rowMailboxId) return registry.mailbox(rowMailboxId);
  return workspaces.length === 1 ? workspaces[0]!.organizationId : undefined;
}

/** Mail commands that act on threads (`threadIds`), split per workspace. */
const THREAD_COMMANDS: ReadonlySet<string> = new Set([
  MAIL_COMMANDS.archive,
  MAIL_COMMANDS.trash,
  MAIL_COMMANDS.move,
  MAIL_COMMANDS.setLabels,
  MAIL_COMMANDS.setRead,
  MAIL_COMMANDS.setStarred,
  MAIL_COMMANDS.snooze,
]);

export interface CommandRouterConfig {
  registry: WorkspaceRegistry;
  /** The client of a workspace, or undefined when it is no longer in the set. */
  api(organizationId: OrgId): ApiClient | undefined;
  /** The client for commands that name no thread (sent without routing: the home). */
  fallback(): ApiClient;
  /** Every workspace's labels (to apply a label by name in another workspace). */
  labels(): Iterable<Label & { organizationId: OrgId }>;
  /**
   * The workspace of a thread the registry doesn't know: from its row (its mailbox's workspace),
   * or the only workspace. Default: the registry alone. Threads nobody owns are refused, never
   * sent to the home by default.
   */
  ownerOf?(threadId: Id<'thr'>): OrgId | undefined;
  /** Most commands remembered for undo and retries. Default 5000. */
  limit?: number;
}

type Command = Parameters<ApiClient['commands']['send']>[0];

/** One workspace's part of a command split across workspaces. */
interface Part {
  id: Id<'cmd'>;
  organizationId: OrgId;
  threadIds: Id<'thr'>[];
  /** The part's payload once its labels are resolved (kept, so a retry sends the same). */
  payload?: Record<string, unknown>;
}

/** A command as routed: its parts and the threads no workspace owns. */
interface Routed {
  parts: Part[];
  unowned: Id<'thr'>[];
}

function bounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number) {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value!);
}

/**
 * A client whose `commands.send` sends each command to the workspace that owns its targets.
 *
 * - Thread commands spanning workspaces are split, one command per workspace. Each part's id is
 *   chosen and recorded before anything is sent, so the outbox's retry of the same command
 *   resends the same parts (the server answers a repeated id with its first answer).
 * - Threads whose workspace isn't known are refused (`skipped`, `not_found`), never guessed.
 * - The answer is per part: what one workspace applied stays applied when another refuses
 *   (those threads come back `skipped`); only when every part is refused is the command.
 * - App labels are applied by name in each thread's workspace, created there if missing (once,
 *   however many commands ask at the same time).
 * - Undo follows the parts. Everything else goes to the fallback client.
 */
export function createCommandRouter(config: CommandRouterConfig): ApiClient {
  const limit = config.limit ?? 5000;
  /** Thread commands by id: how each was split (also for undo). */
  const routedCommands = new Map<string, Routed>();
  /** The workspaces an undo group's commands went to. */
  const groups = new Map<string, Set<OrgId>>();
  /** App labels being created, by workspace and folded name: one create for every caller. */
  const creating = new Map<string, Promise<Id<'lbl'>>>();
  const base = config.fallback();
  const ownerOf = (threadId: Id<'thr'>) =>
    config.registry.thread(threadId) ?? config.ownerOf?.(threadId);

  async function sendTo(organizationId: OrgId | undefined, command: Command) {
    const api = organizationId ? config.api(organizationId) : config.fallback();
    if (!api) {
      return {
        id: command.id ?? newId('cmd'),
        status: 'rejected',
        error: { code: 'forbidden', message: 'You’re no longer in that workspace' },
      } satisfies CommandResponse;
    }
    return api.commands.send(command);
  }

  /** A label of another workspace, resolved by name in `organizationId` (created when missing). */
  async function labelIn(
    organizationId: OrgId,
    labelId: Id<'lbl'>,
    create: boolean,
  ): Promise<Id<'lbl'> | undefined> {
    const all = [...config.labels()];
    const label = all.find((l) => l.id === labelId);
    if (!label || label.organizationId === organizationId) return labelId;
    // Provider labels and folders belong to their mailbox, so to its workspace: keep them.
    if (label.source !== 'app') return labelId;
    const found = resolveLabelName(all, label.name).get(organizationId);
    if (found) return found;
    const key = `${organizationId}:${foldLabelName(label.name)}`;
    const pending = creating.get(key);
    if (pending) return pending;
    if (!create) return undefined;
    const api = config.api(organizationId);
    if (!api) return undefined;
    const made = (async () => {
      const id = newId('lbl');
      const response = await api.commands.send({
        type: MAIL_COMMANDS.createLabel,
        payload: { id, name: label.name, color: label.color },
      });
      if (response.status === 'applied') return id;
      // Made meanwhile (another tab, another command): use that one.
      const again = resolveLabelName([...config.labels()], label.name).get(organizationId);
      if (again) return again;
      throw new Error(response.error.message);
    })();
    creating.set(key, made);
    // Kept once made, until the workspace's labels list it (then the name resolves).
    made.catch(() => creating.delete(key));
    return made;
  }

  async function partPayload(
    command: Command,
    payload: Record<string, unknown>,
    part: Part,
  ): Promise<Record<string, unknown>> {
    if (part.payload) return part.payload;
    let out: Record<string, unknown> = { ...payload, threadIds: part.threadIds };
    if (command.type === MAIL_COMMANDS.setLabels) {
      const add = await Promise.all(
        ((payload.add as Id<'lbl'>[]) ?? []).map((l) => labelIn(part.organizationId, l, true)),
      );
      const remove = await Promise.all(
        ((payload.remove as Id<'lbl'>[]) ?? []).map((l) => labelIn(part.organizationId, l, false)),
      );
      out = {
        ...out,
        add: add.filter((l): l is Id<'lbl'> => l !== undefined),
        remove: remove.filter((l): l is Id<'lbl'> => l !== undefined),
      };
    } else if (command.type === MAIL_COMMANDS.move && typeof payload.labelId === 'string') {
      const labelId = await labelIn(part.organizationId, payload.labelId as Id<'lbl'>, true);
      out = { ...out, labelId };
    }
    part.payload = out;
    return out;
  }

  /** How a thread command splits: recorded on first send, the same on every retry. */
  function route(id: Id<'cmd'>, threadIds: Id<'thr'>[]): Routed {
    const known = routedCommands.get(id);
    if (known) return known;
    const byOrg = new Map<OrgId, Id<'thr'>[]>();
    const unowned: Id<'thr'>[] = [];
    for (const threadId of threadIds) {
      const org = ownerOf(threadId);
      if (!org) {
        unowned.push(threadId);
        continue;
      }
      const list = byOrg.get(org) ?? [];
      list.push(threadId);
      byOrg.set(org, list);
    }
    const parts = [...byOrg].map(([organizationId, ids], index): Part => ({
      // The first part keeps the command's id (one workspace: nothing changes).
      id: index === 0 ? id : newId('cmd'),
      organizationId,
      threadIds: ids,
    }));
    const routed = { parts, unowned };
    bounded(routedCommands, id, routed, limit);
    return routed;
  }

  async function send(command: Command): Promise<CommandResponse> {
    const id = command.id ?? newId('cmd');
    const payload = (command.payload ?? {}) as Record<string, unknown>;

    if (command.type === MAIL_COMMANDS.undo) return undo(command, id, payload);

    if (!THREAD_COMMANDS.has(command.type) || !Array.isArray(payload.threadIds)) {
      return sendTo(undefined, { ...command, id });
    }

    const { parts, unowned } = route(id, payload.threadIds as Id<'thr'>[]);
    const group = typeof payload.undoGroupId === 'string' ? payload.undoGroupId : undefined;
    if (group) {
      const set = groups.get(group) ?? new Set<OrgId>();
      for (const part of parts) set.add(part.organizationId);
      bounded(groups, group, set, limit);
    }
    // A transport failure of any part throws, so the outbox retries the whole command: parts
    // already applied answer their first answer again.
    const answers = await Promise.all(
      parts.map(async (part) =>
        sendTo(part.organizationId, {
          ...command,
          id: part.id,
          payload: await partPayload(command, payload, part),
        }),
      ),
    );
    return combine(id, parts, answers, unowned);
  }

  async function undo(command: Command, id: Id<'cmd'>, payload: Record<string, unknown>) {
    const ids = Array.isArray(payload.commandIds) ? (payload.commandIds as string[]) : undefined;
    const group = typeof payload.undoGroupId === 'string' ? payload.undoGroupId : undefined;
    const targets = new Map<OrgId | undefined, string[] | undefined>();
    if (group) for (const org of groups.get(group) ?? [undefined]) targets.set(org, undefined);
    for (const commandId of ids ?? []) {
      const known = routedCommands.get(commandId);
      const parts = known ? known.parts : [{ id: commandId, organizationId: undefined }];
      for (const part of parts) {
        const list = targets.get(part.organizationId) ?? [];
        list.push(part.id);
        targets.set(part.organizationId, list);
      }
    }
    if (targets.size === 0) targets.set(undefined, ids);
    const answers = await Promise.all(
      [...targets].map(([org, commandIds], index) =>
        sendTo(org, {
          ...command,
          id: index === 0 ? id : newId('cmd'),
          payload: commandIds ? { commandIds } : payload,
        }),
      ),
    );
    return combine(id, [], answers, []);
  }

  return { ...base, commands: { send } };
}

/**
 * One answer for a command sent in parts. Applied when any part applied: the threads of refused
 * parts, and those no workspace owns, come back `skipped` so only they are reverted. Rejected
 * only when nothing applied. Never a `seq`: each part's is in its own workspace's feed, while
 * the outbox compares it with the merged cursor (it confirms on time instead).
 */
function combine(
  id: Id<'cmd'>,
  parts: readonly Part[],
  answers: CommandResponse[],
  unowned: readonly Id<'thr'>[],
): CommandResponse {
  if (answers.length === 1 && unowned.length === 0) {
    // One workspace: its answer as it is (its own result), without the seq.
    const { seq: _seq, ...answer } = answers[0]! as CommandResponse & { seq?: string };
    return { ...answer, id };
  }
  const skipped: { id: string; reason: string }[] = unowned.map((threadId) => ({
    id: threadId,
    reason: 'not_found',
  }));
  const applied = answers.filter((answer) => answer.status === 'applied');
  if (applied.length === 0) {
    const rejected = answers.find((answer) => answer.status === 'rejected');
    return {
      id,
      status: 'rejected',
      error:
        rejected?.status === 'rejected'
          ? rejected.error
          : { code: 'not_found', message: 'Couldn’t tell which workspace these threads are in' },
    };
  }
  let affected = 0;
  answers.forEach((answer, index) => {
    if (answer.status === 'rejected') {
      const reason = answer.error.code === 'forbidden' ? 'forbidden' : 'not_found';
      for (const threadId of parts[index]?.threadIds ?? []) skipped.push({ id: threadId, reason });
      return;
    }
    const result = answer.result as { affected?: number; skipped?: typeof skipped } | undefined;
    affected += result?.affected ?? 0;
    skipped.push(...(result?.skipped ?? []));
  });
  return { id, status: 'applied', result: { affected, skipped } };
}
