// SPDX-License-Identifier: AGPL-3.0-only

// The user's own skills on a thread: a "Skills" menu under the thread's heading lists the custom
// skills that run on threads, and the result shows in a card: text, a `json` answer as data, an
// `actions` answer as its outcomes (suggestions wait in the dock), a draft to open, or calls
// waiting for approval. The command palette runs the user's palette skills here too (on the open
// thread). Runs go through the chat endpoint with the surface they were run from.
import { runAiTurn, surfaceSkills, type AiTurnResult } from '@cophrase/client';
import type { AiSkill } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import {
  AiCard,
  AiPlainText,
  AiThinking,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
  InlineNotice,
} from '@cophrase/ui';
import { IconWand, IconX } from '@tabler/icons-react';
import { useEffect, useSyncExternalStore } from 'react';
import { apiForThread } from '../../mail/store.ts';
import { openDraft } from '../../compose/store.ts';
import { ApprovalItem } from '../approvals.tsx';
import { setSkillPaletteEntries } from '../palette-entries.ts';
import { useSkills } from '../skills/data.ts';
import { refreshApprovals } from '../store.ts';
import { extractActionItems, useActionItemsRunning } from './action-items.tsx';
import { ActionsResult, JsonResult } from './skill-results.tsx';
import { aiErrorMessage } from '../../errors.ts';

interface SkillRunState {
  name: string;
  slug: string;
  status: 'running' | 'done' | 'error';
  result?: AiTurnResult;
}

const states = new Map<string, SkillRunState>();
const listeners = new Set<() => void>();
let version = 0;
function set(threadId: string, state: SkillRunState | undefined) {
  if (state) states.set(threadId, state);
  else states.delete(threadId);
  version++;
  for (const listener of listeners) listener();
}
function useRunState(threadId: string): SkillRunState | undefined {
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => version,
  );
  return states.get(threadId);
}

/** Runs one of the user's skills on the thread (from its menu or the palette); the card shows it. */
export async function runThreadSkill(
  threadId: Id<'thr'>,
  skill: AiSkill,
  surface: 'thread' | 'palette' = 'thread',
) {
  if (states.get(threadId)?.status === 'running') return;
  set(threadId, { name: skill.name, slug: skill.slug!, status: 'running' });
  try {
    const result = await runAiTurn(apiForThread(threadId), {
      text: `/${skill.slug!}`,
      skillKey: skill.slug!,
      threadId,
      surface,
    });
    if (result.approvals.length > 0) refreshApprovals();
    set(threadId, {
      name: skill.name,
      slug: skill.slug!,
      status: result.error ? 'error' : 'done',
      result,
    });
  } catch {
    set(threadId, {
      name: skill.name,
      slug: skill.slug!,
      status: 'error',
      result: {
        runId: null,
        text: '',
        citations: [],
        draftId: null,
        approvals: [],
        manualSends: [],
        error: 'network',
      },
    });
  }
}

/** The thread's "Skills" menu: Action items, then the user's own thread skills. */
export function ThreadSkillsMenu({ threadId }: { threadId: Id<'thr'> }) {
  const { custom } = useSkills();
  const mine = surfaceSkills(custom, 'thread');
  const extracting = useActionItemsRunning(threadId);
  // The palette lists the user's palette skills while this thread is open.
  useEffect(() => {
    setSkillPaletteEntries(
      surfaceSkills(custom, 'palette').map((skill) => ({
        id: `skill:${skill.id}`,
        label: skill.name,
        detail: skill.description.trim() || `/${skill.slug!}`,
        run: () => void runThreadSkill(threadId, skill, 'palette'),
      })),
    );
    return () => setSkillPaletteEntries([]);
  }, [custom, threadId]);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button size="sm" variant="outline" data-testid="ai-thread-skills" />}
      >
        <IconWand stroke={1.75} />
        Skills
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuGroup>
          <DropdownMenuItem
            data-testid="ai-action-items"
            disabled={extracting}
            onClick={() => void extractActionItems(threadId)}
          >
            Action items
          </DropdownMenuItem>
        </DropdownMenuGroup>
        {mine.length > 0 ? (
          <DropdownMenuGroup>
            <DropdownMenuLabel>Your skills</DropdownMenuLabel>
            {mine.map((skill) => (
              <DropdownMenuItem
                key={skill.id}
                data-testid="ai-thread-skill"
                data-skill={skill.slug ?? ''}
                onClick={() => void runThreadSkill(threadId, skill)}
              >
                {skill.name}
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The result of the last custom skill run on this thread. */
export function ThreadSkillCard({ threadId }: { threadId: Id<'thr'> }) {
  const state = useRunState(threadId);
  if (!state) return null;
  const result = state.result;
  return (
    <AiCard
      data-testid="thread-skill-result"
      title={state.name}
      actions={
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Hide result"
          onClick={() => set(threadId, undefined)}
        >
          <IconX />
        </Button>
      }
    >
      {state.status === 'running' ? (
        <AiThinking />
      ) : state.status === 'error' ? (
        <div role="alert" className="text-sm text-fg-secondary" data-testid="thread-skill-error">
          {aiErrorMessage(result?.error ?? 'internal')}
        </div>
      ) : result ? (
        <div className="flex flex-col gap-2">
          {result.json !== undefined ? (
            <JsonResult
              data={result.json}
              citations={result.citations}
              threadId={threadId}
              skillKey={state.slug}
            />
          ) : result.actions ? (
            <ActionsResult actions={result.actions} />
          ) : result.text ? (
            <AiPlainText
              data-testid="thread-skill-text"
              segments={[{ kind: 'text', text: result.text }]}
            />
          ) : null}
          {result.draftId ? (
            <InlineNotice
              action={
                <Button size="xs" variant="outline" onClick={() => void openDraft(result.draftId!)}>
                  Open draft
                </Button>
              }
            >
              Draft by AI ready to review.
            </InlineNotice>
          ) : null}
          {result.approvals.map((approval) => (
            <ApprovalItem key={approval.callId} approval={approval} />
          ))}
        </div>
      ) : null}
    </AiCard>
  );
}
