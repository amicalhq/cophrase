// SPDX-License-Identifier: AGPL-3.0-only

// Commands across workspaces: each thread's command goes to its workspace, a selection spanning
// two is split (one id each) and answered as one, app labels are applied by name in the
// thread's workspace (created there when missing), undo follows the parts, and blob paths are
// owned by the workspace of the ids in them.
import type { ApiClient } from '@cophrase/client';
import { MAIL_COMMANDS, type CommandResponse, type Label } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { WorkspaceRegistry, createCommandRouter, fallbackThreadOwner } from './routing.ts';

const A = 'org_aaaaaaaaaaaaaaaaaaaaaaaaaa' as Id<'org'>;
const B = 'org_bbbbbbbbbbbbbbbbbbbbbbbbbb' as Id<'org'>;
const thr = (n: number): Id<'thr'> => `thr_${String(n).padStart(26, '0')}`;
const lbl = (c: string): Id<'lbl'> => `lbl_${c.repeat(26)}`;

function label(
  id: Id<'lbl'>,
  organizationId: Id<'org'>,
  name: string,
  source: Label['source'] = 'app',
) {
  return { id, name, source, color: null, organizationId } as unknown as Label & {
    organizationId: Id<'org'>;
  };
}

type Sent = { org: Id<'org'>; command: { id?: string; type: string; payload: unknown } };
type Answer = (command: Sent['command']) => CommandResponse | Promise<CommandResponse> | undefined;

function fakeApi(sent: Sent[], org: Id<'org'>, custom?: Answer) {
  return {
    commands: {
      send: async (command: Sent['command']) => {
        sent.push({ org, command });
        const answered = await custom?.(command);
        if (answered) return answered;
        const answer: CommandResponse = {
          id: (command.id ?? 'cmd_x') as Id<'cmd'>,
          status: 'applied',
          result: {
            affected: Array.isArray((command.payload as { threadIds?: unknown[] }).threadIds)
              ? (command.payload as { threadIds: unknown[] }).threadIds.length
              : 0,
            skipped: [],
          },
          seq: '7',
        };
        return Promise.resolve(answer);
      },
    },
  } as unknown as ApiClient;
}

function setup(
  labels: ReturnType<typeof label>[] = [],
  options: {
    answer?: Partial<Record<Id<'org'>, Answer>>;
    ownerOf?: (id: Id<'thr'>) => Id<'org'> | undefined;
  } = {},
) {
  const sent: Sent[] = [];
  const registry = new WorkspaceRegistry(() => undefined);
  registry.recordThreads(A, [{ id: thr(1) }, { id: thr(2) }]);
  registry.recordThreads(B, [{ id: thr(3) }]);
  const apis = {
    [A]: fakeApi(sent, A, options.answer?.[A]),
    [B]: fakeApi(sent, B, options.answer?.[B]),
  };
  const router = createCommandRouter({
    registry,
    api: (org) => apis[org as keyof typeof apis],
    fallback: () => apis[A]!,
    labels: () => labels,
    ...(options.ownerOf ? { ownerOf: options.ownerOf } : {}),
  });
  return { sent, router, registry };
}

const rejected = (command: Sent['command'], code = 'forbidden'): CommandResponse =>
  ({
    id: command.id as Id<'cmd'>,
    status: 'rejected',
    error: { code, message: 'no' },
  }) as CommandResponse;

describe('command router', () => {
  it('sends a command on one workspace’s threads there, with its own id', async () => {
    const { sent, router } = setup();
    const answer = await router.commands.send({
      id: 'cmd_00000000000000000000000001',
      type: MAIL_COMMANDS.setRead,
      payload: { threadIds: [thr(3)], read: true },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.org).toBe(B);
    expect(sent[0]!.command.id).toBe('cmd_00000000000000000000000001');
    expect(answer).toMatchObject({ status: 'applied' });
    // A part's seq is in its own workspace's feed, not the merged cursor: never passed on.
    expect(answer).not.toHaveProperty('seq');
  });

  it('splits a selection across workspaces and sums the answers', async () => {
    const { sent, router } = setup();
    const answer = await router.commands.send({
      id: 'cmd_00000000000000000000000002',
      type: MAIL_COMMANDS.archive,
      payload: { threadIds: [thr(1), thr(3), thr(2)], archived: true },
    });
    expect(sent.map((s) => s.org).sort()).toEqual([A, B]);
    const ids = new Set(sent.map((s) => s.command.id));
    expect(ids.size).toBe(2);
    expect(sent.find((s) => s.org === A)!.command.payload).toMatchObject({
      threadIds: [thr(1), thr(2)],
    });
    expect(answer).toEqual({
      id: 'cmd_00000000000000000000000002',
      status: 'applied',
      result: { affected: 3, skipped: [] },
    });
  });

  it('applies an app label by name in the thread’s workspace, creating it there', async () => {
    const { sent, router } = setup([label(lbl('a'), A, 'Receipts')]);
    await router.commands.send({
      type: MAIL_COMMANDS.setLabels,
      payload: { threadIds: [thr(3)], add: [lbl('a')], remove: [] },
    });
    expect(sent[0]!.org).toBe(B);
    expect(sent[0]!.command.type).toBe(MAIL_COMMANDS.createLabel);
    const created = sent[0]!.command.payload as { id: string; name: string };
    expect(created.name).toBe('Receipts');
    expect(sent[1]!.command.payload).toMatchObject({ add: [created.id], remove: [] });
  });

  it('uses the workspace’s own label of that name, and drops a removal it lacks', async () => {
    const { sent, router } = setup([
      label(lbl('a'), A, 'Receipts'),
      label(lbl('b'), B, 'receipts'),
      label(lbl('c'), A, 'Travel'),
    ]);
    await router.commands.send({
      type: MAIL_COMMANDS.setLabels,
      payload: { threadIds: [thr(3)], add: [lbl('a')], remove: [lbl('c')] },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.command.payload).toMatchObject({ add: [lbl('b')], remove: [] });
  });

  it('undoes each part of a split command in its workspace', async () => {
    const { sent, router } = setup();
    const id = 'cmd_00000000000000000000000003' as Id<'cmd'>;
    await router.commands.send({
      id,
      type: MAIL_COMMANDS.trash,
      payload: { threadIds: [thr(1), thr(3)], trashed: true },
    });
    const parts = new Map(sent.map((s) => [s.org, s.command.id]));
    sent.length = 0;
    await router.commands.send({ type: MAIL_COMMANDS.undo, payload: { commandIds: [id] } });
    expect(sent.map((s) => [s.org, s.command.payload])).toEqual(
      expect.arrayContaining([
        [A, { commandIds: [parts.get(A)] }],
        [B, { commandIds: [parts.get(B)] }],
      ]),
    );
  });
});

describe('command router: unknown threads, parts and retries', () => {
  it('refuses a thread no workspace owns instead of sending it to the home', async () => {
    const { sent, router } = setup();
    const answer = await router.commands.send({
      id: 'cmd_00000000000000000000000010',
      type: MAIL_COMMANDS.archive,
      payload: { threadIds: [thr(99)], archived: true },
    });
    expect(sent).toHaveLength(0);
    expect(answer).toMatchObject({ status: 'rejected', error: { code: 'not_found' } });
  });

  it('asks ownerOf for threads the registry doesn’t know (their mailbox’s workspace)', async () => {
    const { sent, router } = setup([], { ownerOf: (id) => (id === thr(99) ? B : undefined) });
    await router.commands.send({
      type: MAIL_COMMANDS.setRead,
      payload: { threadIds: [thr(99)], read: true },
    });
    expect(sent.map((s) => s.org)).toEqual([B]);
  });

  it('splits a mixed known and unknown selection: known parts apply, unknown ones are skipped, and undo follows', async () => {
    const { sent, router } = setup();
    const id = 'cmd_00000000000000000000000011' as Id<'cmd'>;
    const answer = await router.commands.send({
      id,
      type: MAIL_COMMANDS.archive,
      payload: { threadIds: [thr(1), thr(99), thr(3)], archived: true },
    });
    expect(sent.map((s) => s.org).sort()).toEqual([A, B]);
    expect(
      sent.flatMap((s) => (s.command.payload as { threadIds: string[] }).threadIds),
    ).not.toContain(thr(99));
    expect(answer).toEqual({
      id,
      status: 'applied',
      result: { affected: 2, skipped: [{ id: thr(99), reason: 'not_found' }] },
    });
    const parts = new Map(sent.map((s) => [s.org, s.command.id]));
    sent.length = 0;
    await router.commands.send({ type: MAIL_COMMANDS.undo, payload: { commandIds: [id] } });
    expect(sent.map((s) => [s.org, s.command.payload])).toEqual(
      expect.arrayContaining([
        [A, { commandIds: [parts.get(A)] }],
        [B, { commandIds: [parts.get(B)] }],
      ]),
    );
  });

  it('keeps what one workspace applied when another refuses: only those threads are skipped', async () => {
    const { router } = setup([], { answer: { [B]: (command) => rejected(command) } });
    const answer = await router.commands.send({
      id: 'cmd_00000000000000000000000012',
      type: MAIL_COMMANDS.trash,
      payload: { threadIds: [thr(1), thr(3)], trashed: true },
    });
    expect(answer).toMatchObject({
      status: 'applied',
      result: { affected: 1, skipped: [{ id: thr(3), reason: 'forbidden' }] },
    });
  });

  it('retries a split command with the same part ids (recorded before sending)', async () => {
    let fail = true;
    const { sent, router } = setup([], {
      answer: {
        [B]: () => {
          if (!fail) return undefined;
          fail = false;
          throw new Error('network');
        },
      },
    });
    const command = {
      id: 'cmd_00000000000000000000000013' as Id<'cmd'>,
      type: MAIL_COMMANDS.archive,
      payload: { threadIds: [thr(1), thr(3)], archived: true },
    };
    await expect(router.commands.send(command)).rejects.toThrow('network');
    const first = sent.map((s) => [s.org, s.command.id]);
    sent.length = 0;
    const answer = await router.commands.send(command);
    expect(sent.map((s) => [s.org, s.command.id])).toEqual(expect.arrayContaining(first));
    expect(answer).toMatchObject({ status: 'applied', result: { affected: 2 } });
  });

  it('creates a missing label once when two commands race, and reuses it after a name clash', async () => {
    const labels = [label(lbl('a'), A, 'Receipts')];
    const { sent, router } = setup(labels, {
      answer: {
        [B]: (command) => {
          if (command.type !== MAIL_COMMANDS.createLabel) return undefined;
          // Made meanwhile elsewhere: the create clashes, the label is there now.
          labels.push(label(lbl('z'), B, 'Receipts'));
          return rejected(command, 'conflict');
        },
      },
    });
    await Promise.all([
      router.commands.send({
        type: MAIL_COMMANDS.setLabels,
        payload: { threadIds: [thr(3)], add: [lbl('a')], remove: [] },
      }),
      router.commands.send({
        type: MAIL_COMMANDS.setLabels,
        payload: { threadIds: [thr(3)], add: [lbl('a')], remove: [] },
      }),
    ]);
    expect(sent.filter((s) => s.command.type === MAIL_COMMANDS.createLabel)).toHaveLength(1);
    const applies = sent.filter((s) => s.command.type === MAIL_COMMANDS.setLabels);
    expect(applies.map((s) => (s.command.payload as { add: string[] }).add)).toEqual([
      [lbl('z')],
      [lbl('z')],
    ]);
  });
});

describe('workspace registry', () => {
  it('owns blob paths by the ids in them', () => {
    const registry = new WorkspaceRegistry((mailboxId) =>
      mailboxId === 'mbx_bbbbbbbbbbbbbbbbbbbbbbbbbb' ? B : undefined,
    );
    registry.recordDetail(A, {
      thread: { id: thr(9) },
      messages: [
        {
          id: 'msg_aaaaaaaaaaaaaaaaaaaaaaaaaa',
          attachments: [{ id: 'att_aaaaaaaaaaaaaaaaaaaaaaaaaa' }],
        },
      ],
    } as never);
    expect(registry.pathOwner('/v1/mail/blobs/attachments/att_aaaaaaaaaaaaaaaaaaaaaaaaaa')).toBe(A);
    expect(registry.pathOwner('/v1/mail/blobs/inline/msg_aaaaaaaaaaaaaaaaaaaaaaaaaa/cid')).toBe(A);
    expect(registry.pathOwner('/v1/mail/avatars/image/mbx_bbbbbbbbbbbbbbbbbbbbbbbbbb')).toBe(B);
    expect(registry.pathOwner('/v1/blobs/blb_unknown')).toBeUndefined();
  });
});

describe('a thread’s workspace when the registry has dropped it', () => {
  it('keeps an open (held) thread’s workspace past the cap, until every hold is released', () => {
    const registry = new WorkspaceRegistry(() => undefined);
    registry.recordThreads(B, [{ id: thr(1) }]);
    const release = registry.holdThread(thr(1), B);
    const again = registry.holdThread(thr(1), B);
    // Enough newer threads to push the first out of the capped map.
    registry.recordThreads(
      A,
      Array.from({ length: 20_001 }, (_, i) => ({ id: thr(i + 2) })),
    );
    expect(registry.thread(thr(1))).toBe(B);
    release();
    release();
    expect(registry.thread(thr(1))).toBe(B);
    again();
    expect(registry.thread(thr(1))).toBeUndefined();
  });

  it('never guesses the only workspace for a thread whose mailbox is gone', () => {
    const mailboxes = new Map<string, Id<'org'>>([['mbx_home', A]]);
    const registry = new WorkspaceRegistry((id) => mailboxes.get(id));
    const onlyHome = [{ organizationId: A }];
    // Its row's mailbox is still here: that mailbox's workspace.
    expect(fallbackThreadOwner(registry, 'mbx_home', onlyHome)).toBe(A);
    // Its row names a mailbox that left with its workspace: nobody's, not the home's.
    expect(fallbackThreadOwner(registry, 'mbx_team', onlyHome)).toBeUndefined();
    // No row at all, one workspace: that one; two: unknown.
    expect(fallbackThreadOwner(registry, undefined, onlyHome)).toBe(A);
    expect(
      fallbackThreadOwner(registry, undefined, [{ organizationId: A }, { organizationId: B }]),
    ).toBeUndefined();
  });
});
