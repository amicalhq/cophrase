// SPDX-License-Identifier: AGPL-3.0-only

// Asks across a person's workspaces: the workspaces come from their memberships (never a
// non-member's or a suspended one), retrieval fuses them by reciprocal rank; the provider is
// chosen before anything is read (a provider source's row where `pickWorkspace` says and the
// source admits, else the person's own key in the home, else unavailable); the source is told of
// every call with the workspace whose row served it; a workspace's own provider is never used,
// also when the run resumes after approval; acting calls run in the mail's workspace; later
// ordinary turns never see cross answers.
import type { CommandResponse } from '@cophrase/contracts';
import {
  personalWorkspaces,
  trustedScope,
  type DatabaseHandle,
  members,
  organizations,
} from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { createMailbox, upsertBodies, upsertFolders, upsertMessages } from '@cophrase/mail';
import {
  installWorkspacePolicy,
  OPEN_WORKSPACE_POLICY,
  type RequestContext,
} from '@cophrase/server';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  askAcrossWorkspaces,
  crossAskProvider,
  withoutCrossAnswers,
} from '../src/cross-workspace/ask.ts';
import { reachableWorkspaces, searchAcrossWorkspaces } from '../src/cross-workspace/retrieval.ts';
import { reciprocalRankFusion } from '../src/embeddings/search.ts';
import {
  pickSourceWorkspace,
  sourceProviderId,
  syncSourceProvider,
  type ProviderSource,
  type SourceCall,
} from '../src/provider-sources.ts';
import { resumeAskRun } from '../src/policy/resume.ts';
import { mailWorkAvailability } from '../src/runtime/availability.ts';
import { aiProviders } from '../src/schema.ts';
import { configureSkills } from '../src/skills/services.ts';
import { modelForTier, type FakeAiProvider } from '../src/testing/index.ts';
import {
  createAiDatabase,
  createHarness,
  DRIVERS,
  fakeAiSettings,
  resetAi,
  rows,
  type Harness,
} from './helpers.ts';

type ProviderMessage = Parameters<typeof upsertMessages>[2][number];

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`asks across workspaces on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let home: RequestContext;
    // B: a member; C: not a member (mail owned by the person all the same); D: suspended.
    const teamB = newId('org');
    const teamC = newId('org');
    const teamD = newId('org');
    const threadIn = new Map<Id<'org'>, Id<'thr'>>();
    let choice: Id<'org'> | null = null;
    const candidates: Id<'org'>[][] = [];
    let admits = true;
    let pickFails = false;
    let homeSuspended = false;
    const admitted: Id<'org'>[] = [];
    const recorded: SourceCall[] = [];
    const source: ProviderSource = {
      id: 'sample',
      providerType: 'openai',
      displayName: 'Sample AI',
      modelLabel: (tier) => `sample-${tier}`,
      endpoint: () => ({ apiKey: 'sample-key-not-real', baseUrl: null }),
      adapter: undefined as unknown as FakeAiProvider,
      model: (tier) => modelForTier(tier === 'embedding' ? 'fast' : tier),
      available: (_db, organizationId) => Promise.resolve(organizationId === teamB),
      admit: (_db, request) => {
        admitted.push(request.organizationId);
        return Promise.resolve(
          admits ? { ok: true } : { ok: false, reason: 'sample_limit', until: null },
        );
      },
      recordCall: (_tx, call) => {
        recorded.push(call);
        return Promise.resolve();
      },
      pickWorkspace: (_db, input) => {
        candidates.push([...input.candidateOrganizationIds]);
        if (pickFails) return Promise.reject(new Error('sample read failed'));
        return Promise.resolve(choice);
      },
    };
    let ownProvider: Id<'aip'>;
    let workspaceProvider: Id<'aip'>;
    let removePolicy: () => void = () => {};
    const ask = (content: string) => [{ role: 'user' as const, content }];

    async function mailbox(organizationId: Id<'org'>, subject: string): Promise<Id<'thr'>> {
      const { db } = handle;
      const mailboxId = await db.transaction((tx) =>
        createMailbox(tx, {
          organizationId,
          ownerUserId: h.identity.userId,
          provider: 'gmail',
          address: `me+${organizationId}@example.test`,
          capabilities: {
            multiLabel: true,
            categories: false,
            folders: false,
            serverSearch: true,
            write: false,
          },
          authMethod: 'oauth',
          status: 'ready',
        }),
      );
      const ref = { id: mailboxId, organizationId };
      await db.transaction((tx) =>
        upsertFolders(tx, ref, [
          {
            providerId: 'INBOX',
            name: 'INBOX',
            parentProviderId: null,
            type: 'system',
            systemId: 'inbox',
            isFolder: false,
          },
        ]),
      );
      const message: ProviderMessage = {
        providerMessageId: `p-${organizationId}`,
        providerThreadId: `t-${organizationId}`,
        rfcMessageId: `<${organizationId}@example.test>`,
        inReplyTo: null,
        references: [],
        from: { name: 'Alice Example', email: 'alice@example.test' },
        to: [{ email: 'me@example.test' }],
        cc: [],
        bcc: [],
        replyTo: [],
        subject,
        snippet: `${subject} quarterly`,
        internalDate: new Date(h.clock.now - 60_000),
        unread: true,
        starred: false,
        draft: false,
        attachments: [],
        sizeEstimate: 1000,
        providerVersion: null,
        placements: [{ folderProviderId: 'INBOX' }],
      };
      await db.transaction((tx) => upsertMessages(tx, ref, [message]));
      await db.transaction((tx) =>
        upsertBodies(tx, ref, [
          {
            providerMessageId: message.providerMessageId,
            text: `${subject}: the quarterly plan.`,
            html: null,
          },
        ]),
      );
      const [row] = rows<{ thread_id: Id<'thr'> }>(
        await db.execute(
          sql`select thread_id from mail.messages where organization_id = ${organizationId}`,
        ),
      );
      return row!.thread_id;
    }

    async function join(organizationId: Id<'org'>): Promise<void> {
      await handle.db.insert(members).values({
        id: newId('mem'),
        organizationId,
        userId: h.identity.userId,
        role: 'member',
        createdAt: new Date(),
      });
    }

    async function leave(organizationId: Id<'org'>): Promise<void> {
      await handle.db
        .delete(members)
        .where(and(eq(members.organizationId, organizationId), eq(members.userId, home.userId)));
    }

    /** The person's tiers point at the workspace's own provider only. */
    const workspaceTiersOnly = () => h.setAi(fakeAiSettings(workspaceProvider));

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      h = await createHarness(handle, { module: { providerSources: [source] } });
      (source as { adapter: unknown }).adapter = h.fake;
      removePolicy = installWorkspacePolicy({
        ...OPEN_WORKSPACE_POLICY,
        access: (_db, organizationId) =>
          Promise.resolve(
            organizationId === teamD || (homeSuspended && organizationId === home.organizationId)
              ? { state: 'suspended' as const, reason: 'test' }
              : { state: 'ok' as const, reason: '' },
          ),
      });
      home = {
        deployment: 'embedded',
        userId: h.identity.userId,
        organizationId: h.identity.organizationId,
        actor: `user:${h.identity.userId}`,
        authMethod: 'local',
        role: 'owner',
      };
      for (const [id, name] of [
        [teamB, 'Team B'],
        [teamC, 'Team C'],
        [teamD, 'Team D'],
      ] as const) {
        await handle.db.insert(organizations).values({ id, name, slug: id, createdAt: new Date() });
      }
      await join(teamB);
      await join(teamD);
      threadIn.set(home.organizationId, await mailbox(home.organizationId, 'Home quarterly plan'));
      threadIn.set(teamB, await mailbox(teamB, 'Team B quarterly plan'));
      threadIn.set(teamC, await mailbox(teamC, 'Team C quarterly secret'));
      threadIn.set(teamD, await mailbox(teamD, 'Team D quarterly hidden'));
      ownProvider = await h.addProvider();
      workspaceProvider = newId('aip');
      await handle.db.insert(aiProviders).values({
        id: workspaceProvider,
        organizationId: home.organizationId,
        ownerType: 'organization',
        ownerId: home.organizationId,
        providerType: 'openai_compatible',
        displayName: 'Workspace models',
        baseUrl: 'http://localhost:11434/v1',
        secretId: null,
      });
      await syncSourceProvider(handle.db, source, trustedScope(teamB), true);
    });
    afterAll(async () => {
      removePolicy();
      await h?.close();
      await handle?.close();
    });
    beforeEach(async () => {
      await resetAi(handle);
      await handle.db.execute(sql`delete from ai.ai_runs`);
      h.fake.reset();
      choice = null;
      admits = true;
      pickFails = false;
      homeSuspended = false;
      admitted.length = 0;
      recorded.length = 0;
      candidates.length = 0;
      configureSkills(h.ai.deps, { runCommand: h.ai.deps.api().runCommand });
    });

    /** Records each command the runtime issues with its workspace; applies nothing. */
    function recordCommands(): { type: string; organizationId: string }[] {
      const issued: { type: string; organizationId: string }[] = [];
      configureSkills(h.ai.deps, {
        runCommand: (request, ctx) => {
          issued.push({ type: request.type, organizationId: ctx.organizationId });
          const response: CommandResponse = { id: request.id, status: 'applied', result: null };
          return Promise.resolve({ response, replayed: false });
        },
      });
      return issued;
    }

    async function usage() {
      return rows<{
        id: string;
        organization_id: string;
        provider_id: string | null;
        input_tokens: number;
        output_tokens: number;
      }>(
        await handle.db.execute(
          sql`select id, organization_id, provider_id, input_tokens, output_tokens from ai.ai_usage`,
        ),
      );
    }

    /** The `aiAcrossWorkspaces` capability as `harness`'s person sees it. */
    async function acrossCapability(harness: Harness = h) {
      return (await harness.app.inject({ method: 'GET', url: '/v1/capabilities' })).json<{
        capabilities: Record<string, { version: number; enabled?: boolean; reason?: string }>;
      }>().capabilities.aiAcrossWorkspaces;
    }

    it('turns work on specific mail off with no_provider when its workspace has no AI', async () => {
      const off = { available: false, reason: 'no_provider' };
      expect(await mailWorkAvailability(h.ai.deps, home)).toEqual(off);
      expect(
        await mailWorkAvailability(h.ai.deps, { ...home, organizationId: trustedScope(teamC) }),
      ).toEqual(off);
      expect(
        await mailWorkAvailability(h.ai.deps, { ...home, organizationId: trustedScope(teamB) }),
      ).toEqual({ available: true });
      // Capabilities say the same for the request's workspace.
      const capability = async () =>
        (await h.app.inject({ method: 'GET', url: '/v1/capabilities' })).json<{
          capabilities: Record<string, { enabled?: boolean; reason?: string }>;
        }>().capabilities.aiMailWork;
      expect(await capability()).toEqual({ version: 1, enabled: false, reason: 'no_provider' });
      // "All my mail" from the chat route: with nothing to answer it, the turn fails with
      // no_provider and reads nothing.
      const started = await h.app.inject({
        method: 'POST',
        url: '/v1/ai/chat',
        payload: {
          messages: [
            { id: 'a', role: 'user', parts: [{ type: 'text', text: 'What is planned?' }] },
          ],
          scope: 'all_mail',
        },
      });
      expect(started.statusCode, started.body).toBe(200);
      const { runId } = started.json<{ runId: string }>();
      await vi.waitFor(async () => {
        const [run] = rows<{ error_code: string | null }>(
          await handle.db.execute(sql`select error_code from ai.ai_runs where id = ${runId}`),
        );
        expect(run?.error_code).toBe('no_provider');
      });
      expect(h.fake.calls).toEqual([]);
      await h.setAi(fakeAiSettings(ownProvider));
      expect(await mailWorkAvailability(h.ai.deps, home)).toEqual({ available: true });
      expect(await capability()).toEqual({ version: 1 });
    });

    describe('retrieval', () => {
      it('fuses ranked lists by reciprocal rank with k = 60', () => {
        expect(
          reciprocalRankFusion([
            ['a', 'b'],
            ['b', 'c'],
          ]),
        ).toEqual(['b', 'a', 'c']);
      });

      it('reaches members’ workspaces only, never a non-member’s or a suspended one', async () => {
        const contexts = await reachableWorkspaces(handle.db, home);
        expect(contexts.map((c) => [c.organizationId, c.role])).toEqual([
          [home.organizationId, 'owner'],
          [teamB, 'member'],
        ]);
        const hits = await searchAcrossWorkspaces(h.ai.deps, handle.db, contexts, {
          query: 'quarterly',
          limit: 10,
          runId: newId('run'),
          askSource: null,
        });
        expect(hits.map((hit) => hit.thread.id)).toEqual([
          threadIn.get(home.organizationId),
          threadIn.get(teamB),
        ]);
      });

      it('never fans out for a token caller', async () => {
        const token: RequestContext = { ...home, authMethod: 'token' };
        expect((await reachableWorkspaces(handle.db, token)).map((c) => c.organizationId)).toEqual([
          home.organizationId,
        ]);
      });
    });

    describe('choosing the provider', () => {
      it('ignores a choice that is not one of the candidates', async () => {
        choice = teamC;
        expect(
          await pickSourceWorkspace([source], handle.db, {
            userId: home.userId,
            candidateOrganizationIds: [home.organizationId, teamB],
            now: new Date(h.clock.now),
          }),
        ).toBeNull();
        expect(
          await pickSourceWorkspace([], handle.db, {
            userId: home.userId,
            candidateOrganizationIds: [home.organizationId],
            now: new Date(h.clock.now),
          }),
        ).toBeNull();
        choice = teamB;
        expect(
          await pickSourceWorkspace([source], handle.db, {
            userId: home.userId,
            candidateOrganizationIds: [home.organizationId, teamB],
            now: new Date(h.clock.now),
          }),
        ).toEqual({ source, organizationId: teamB });
      });

      it('uses a source where it picks and admits, then the own key, else none', async () => {
        const contexts = await reachableWorkspaces(handle.db, home);
        await h.setAi(fakeAiSettings(ownProvider));
        choice = teamB;
        expect(await crossAskProvider(h.ai.deps, contexts, 'standard')).toEqual({
          kind: 'source',
          sourceId: 'sample',
          organizationId: teamB,
        });
        // B refuses a call now: the own key in the home.
        admits = false;
        expect(await crossAskProvider(h.ai.deps, contexts, 'standard')).toEqual({ kind: 'own' });
        admits = true;
        choice = teamC;
        expect(await crossAskProvider(h.ai.deps, contexts, 'standard')).toEqual({ kind: 'own' });
        choice = null;
        expect(await crossAskProvider(h.ai.deps, contexts, 'standard')).toEqual({ kind: 'own' });
        await resetAi(handle);
        expect(await crossAskProvider(h.ai.deps, contexts, 'standard')).toBeNull();
      });

      it('reports aiAcrossWorkspaces to a person with several workspaces', async () => {
        const off = { version: 1, enabled: false, reason: 'no_provider' };
        await workspaceTiersOnly();
        expect(await acrossCapability()).toEqual(off);
        // A source answers in B.
        choice = teamB;
        expect(await acrossCapability()).toEqual({ version: 1 });
        // It refuses now: nothing else answers.
        admits = false;
        expect(await acrossCapability()).toEqual(off);
        admits = true;
        choice = null;
        // The person's own key in the home.
        await h.setAi(fakeAiSettings(ownProvider));
        expect(await acrossCapability()).toEqual({ version: 1 });
        // With one reachable workspace an ask over all mail is an ordinary one: not reported.
        await leave(teamB);
        try {
          expect(await acrossCapability()).toBeUndefined();
        } finally {
          await join(teamB);
        }
      });

      it('reports aiAcrossWorkspaces off, never failing the capabilities read, when a read fails', async () => {
        await h.setAi(fakeAiSettings(ownProvider));
        pickFails = true;
        const response = await h.app.inject({ method: 'GET', url: '/v1/capabilities' });
        expect(response.statusCode, response.body).toBe(200);
        const { capabilities } = response.json<{
          capabilities: Record<string, { version: number; enabled?: boolean; reason?: string }>;
        }>();
        expect(capabilities.aiAcrossWorkspaces).toEqual({
          version: 1,
          enabled: false,
          reason: 'no_provider',
        });
        // The rest of the read is unaffected.
        expect(capabilities.aiMailWork).toEqual({ version: 1 });
      });

      it('reports aiAcrossWorkspaces off when the request is in the person’s suspended home', async () => {
        await h.setAi(fakeAiSettings(ownProvider));
        expect(await acrossCapability()).toEqual({ version: 1 });
        homeSuspended = true;
        expect(await acrossCapability()).toEqual({
          version: 1,
          enabled: false,
          reason: 'no_provider',
        });
      });

      it('never uses a workspace provider, and reads nothing when unavailable', async () => {
        await workspaceTiersOnly();
        const outcome = await askAcrossWorkspaces(h.ai.deps, home, {
          messages: ask('What is planned?'),
        });
        expect(outcome).toEqual({ status: 'unavailable', reason: 'no_provider' });
        expect(h.fake.calls).toEqual([]);
        expect(rows(await handle.db.execute(sql`select id from ai.ai_runs`))).toEqual([]);
      });

      it('takes the ordinary path with one reachable workspace', async () => {
        await workspaceTiersOnly();
        await leave(teamB);
        try {
          h.fake.on({ tier: 'standard' }).reply({ text: 'Just the home.' });
          const outcome = await askAcrossWorkspaces(h.ai.deps, home, {
            messages: ask('What is planned?'),
          });
          expect(outcome).toMatchObject({ status: 'answered', provider: null });
          expect(h.fake.calls[0]!.providerId).toBe(workspaceProvider);
        } finally {
          await join(teamB);
        }
      });
    });

    describe('asking', () => {
      it('tells the source of every call with the picked workspace, the run living in the home', async () => {
        await workspaceTiersOnly();
        choice = teamB;
        h.fake
          .on({ tier: 'standard' })
          .replies(
            { toolCalls: [{ toolName: 'search_mail', input: { query: 'quarterly' } }] },
            { text: 'Both teams plan the quarter [t1] [t2].' },
          );
        const outcome = await askAcrossWorkspaces(h.ai.deps, home, {
          messages: ask('What is planned?'),
          decide: () => 'run',
        });
        expect(outcome.status).toBe('answered');
        // Citations name the workspace of the mail they cite.
        const cited = (outcome as { ask: { citations: { organizationId?: string }[] } }).ask
          .citations;
        expect(new Set(cited.map((c) => c.organizationId))).toEqual(
          new Set([home.organizationId, teamB]),
        );
        const second = h.fake.calls[1]!.prompt;
        expect(second).toContain('Home quarterly plan');
        expect(second).toContain('Team B quarterly plan');
        expect(second).not.toContain('Team C');
        expect(second).not.toContain('Team D');
        expect(h.fake.calls[0]!.tools).not.toContain('send_draft');
        expect(h.fake.calls[0]!.tools).not.toContain('run_skill');
        expect(h.fake.calls.map((c) => c.providerId)).toEqual([
          sourceProviderId('sample', teamB),
          sourceProviderId('sample', teamB),
        ]);
        const rowsNow = await usage();
        expect(rowsNow.length).toBe(2);
        for (const row of rowsNow) expect(row.organization_id).toBe(home.organizationId);
        // One call each, with its usage row's id and token counts.
        expect(recorded.map((call) => call.usageId).sort()).toEqual(
          rowsNow.map((row) => row.id).sort(),
        );
        for (const call of recorded) {
          const row = rowsNow.find((candidate) => candidate.id === call.usageId)!;
          expect(call).toMatchObject({
            organizationId: home.organizationId,
            sourceOrganizationId: teamB,
            userId: home.userId,
            tier: 'standard',
            kind: 'live',
            model: modelForTier('standard'),
            outcome: 'ok',
            inputTokens: row.input_tokens,
            outputTokens: row.output_tokens,
          });
        }
        expect(new Set(admitted)).toEqual(new Set([teamB]));
        expect(
          rows<{ organization_id: string }>(
            await handle.db.execute(sql`select organization_id from ai.ai_runs`),
          ),
        ).toEqual([{ organization_id: home.organizationId }]);

        // A later ordinary turn of the conversation never sees that answer.
        const history = [
          ...ask('What is planned?'),
          { role: 'assistant' as const, content: 'Both teams plan the quarter [t1] [t2].' },
          { role: 'assistant' as const, content: 'Something else.' },
          ...ask('And then?'),
        ];
        expect((await withoutCrossAnswers(h.ai.deps, home, history)).map((m) => m.content)).toEqual(
          ['What is planned?', 'Something else.', 'And then?'],
        );
      });

      it('answers on the own key in the home and runs acting calls in the mail’s workspace', async () => {
        await h.setAi(fakeAiSettings(ownProvider));
        const issued = recordCommands();
        h.fake.on({ tier: 'standard' }).replies(
          {
            toolCalls: [
              { toolName: 'mark_read', input: { threadIds: [threadIn.get(teamB)], read: true } },
            ],
          },
          { text: 'Marked it read.' },
        );
        const outcome = await askAcrossWorkspaces(h.ai.deps, home, {
          messages: ask('Mark the team plan read'),
          decide: () => 'run',
        });
        expect(outcome).toMatchObject({
          status: 'answered',
          provider: { kind: 'own' },
          providerOrganizationId: home.organizationId,
        });
        expect(issued).toEqual([{ type: 'mail.thread.set_read', organizationId: teamB }]);
        const rowsNow = await usage();
        expect(rowsNow.length).toBeGreaterThan(0);
        for (const row of rowsNow) expect(row.provider_id).toBe(ownProvider);
        expect(admitted).toEqual([]);
        expect(recorded).toEqual([]);
      });
    });

    describe('all my mail from another workspace’s request', () => {
      let inTeam: Harness;
      beforeAll(async () => {
        await handle.db
          .insert(personalWorkspaces)
          .values({ userId: home.userId, organizationId: home.organizationId })
          .onConflictDoNothing();
        inTeam = await createHarness(handle, {
          // The same key cipher, so the home's own key opens here too.
          module: { providerSources: [source], cipher: h.ai.deps.options.cipher },
          identity: { userId: home.userId, organizationId: teamB },
        });
      });
      afterAll(async () => {
        await inTeam?.close();
        await handle.db
          .delete(personalWorkspaces)
          .where(eq(personalWorkspaces.userId, home.userId));
      });

      it('runs in the home: stored there, the home ranked last, on the home’s own key', async () => {
        await h.setAi(fakeAiSettings(ownProvider));
        inTeam.fake.on({ tier: 'standard' }).replies({ text: 'All planned.' });
        const started = await inTeam.app.inject({
          method: 'POST',
          url: '/v1/ai/chat',
          payload: {
            messages: [
              { id: 'a', role: 'user', parts: [{ type: 'text', text: 'What is planned?' }] },
            ],
            scope: 'all_mail',
          },
        });
        expect(started.statusCode, started.body).toBe(200);
        const { runId } = started.json<{ runId: string }>();
        await vi.waitFor(async () => {
          const [run] = rows<{ state: string; organization_id: string; error_code: string | null }>(
            await handle.db.execute(
              sql`select state, organization_id, error_code from ai.ai_runs where id = ${runId}`,
            ),
          );
          expect(run).toMatchObject({
            organization_id: home.organizationId,
            state: 'succeeded',
            error_code: null,
          });
        });
        // The home comes first among the candidates.
        expect(candidates).toEqual([[home.organizationId, teamB]]);
        expect(inTeam.fake.calls.map((c) => c.providerId)).toEqual([ownProvider]);
        const rowsNow = await usage();
        expect(rowsNow.length).toBeGreaterThan(0);
        for (const row of rowsNow) {
          expect(row).toMatchObject({
            organization_id: home.organizationId,
            provider_id: ownProvider,
          });
        }
        expect(recorded).toEqual([]);
      });

      it('reports aiAcrossWorkspaces the same from another workspace’s request', async () => {
        await h.setAi(fakeAiSettings(ownProvider));
        expect(await acrossCapability(inTeam)).toEqual({ version: 1 });
        await resetAi(handle);
        expect(await acrossCapability(inTeam)).toEqual({
          version: 1,
          enabled: false,
          reason: 'no_provider',
        });
      });
    });

    describe('resuming after approval', () => {
      async function waitingRun(): Promise<{ runId: Id<'run'>; callId: string }> {
        h.fake.on({ tier: 'standard' }).replies(
          {
            toolCalls: [
              { toolName: 'mark_read', input: { threadIds: [threadIn.get(teamB)], read: true } },
            ],
          },
          { text: 'Done.' },
        );
        const outcome = await askAcrossWorkspaces(h.ai.deps, home, {
          messages: ask('Mark the team plan read'),
          decide: () => 'ask',
        });
        expect(outcome).toMatchObject({ status: 'answered' });
        const runId = (outcome as { ask: { runId: Id<'run'> } }).ask.runId;
        const [run] = rows<{ steps: { kind: string; callId?: string }[] }>(
          await handle.db.execute(sql`select steps from ai.ai_runs where id = ${runId}`),
        );
        const callId = run!.steps.find((s) => s.kind === 'approval')!.callId!;
        const decided = await h.command('ai.run.decide', { runId, callId, approve: true });
        expect(decided.status).toBe('applied');
        return { runId, callId };
      }

      const resume = (runId: Id<'run'>) =>
        resumeAskRun(
          h.ai.deps,
          { runId, organizationId: home.organizationId, userId: home.userId },
          { claimant: 'test' },
        );

      it('keeps the provider, its workspace and the mail’s workspace', async () => {
        await workspaceTiersOnly();
        choice = teamB;
        const issued = recordCommands();
        const { runId } = await waitingRun();
        expect(issued).toEqual([]);
        const resumed = await resume(runId);
        expect(resumed).toMatchObject({ status: 'resumed', finish: 'done', text: 'Done.' });
        expect(issued).toEqual([{ type: 'mail.thread.set_read', organizationId: teamB }]);
        // Never the home's tier models (the workspace's own provider).
        expect(h.fake.calls.map((c) => c.providerId)).toEqual([
          sourceProviderId('sample', teamB),
          sourceProviderId('sample', teamB),
        ]);
        for (const row of await usage()) expect(row.provider_id).not.toBe(workspaceProvider);
        expect(recorded.length).toBe(2);
        for (const call of recorded) expect(call.sourceOrganizationId).toBe(teamB);
      });

      it('fails when the source’s workspace is no longer reachable', async () => {
        await workspaceTiersOnly();
        choice = teamB;
        const issued = recordCommands();
        const { runId } = await waitingRun();
        await leave(teamB);
        try {
          expect(await resume(runId)).toEqual({
            status: 'skipped',
            why: 'cross_workspace_unavailable',
          });
          expect(issued).toEqual([]);
          expect(h.fake.calls).toHaveLength(1);
        } finally {
          await join(teamB);
        }
      });
    });
  });
}
