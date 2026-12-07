// SPDX-License-Identifier: AGPL-3.0-only

// Context loading: what a skill reads before its model call (`SkillConfig.context`), one loader
// per spec kind in `loaders/` (registry: `loaders/index.ts`). Mail and
// calendar text enters the prompt only through `untrustedContent`, which wraps it as data under a
// random boundary and marks the run untrusted in the same step (sticky metadata; the approval
// floors read it). Each block carries a reference tag ([m1], [t1], [e1]) the model cites; tags
// map back to message, thread and event refs, so a citation can only name what was loaded.
//
// Budgets (AI_LIMITS): at most 6,000 tokens per message and 24,000 for all mail in a request;
// message sets hold at most 200 messages (the oldest dropped and noted). Calendar loaders add
// nothing when the calendar module is not composed.
import type { CalendarAvailability, Citation } from '@cophrase/contracts';
import type { RunInputRef } from '../schema.ts';
import {
  CitationRegistry,
  ContextBuilder,
  type LoadContextInput,
  type LoadedThread,
} from './loaders/builder.ts';
import { loaderOf } from './loaders/index.ts';

export {
  CitationRegistry,
  type LoadContextInput,
  type LoadedThread,
  type SkillInvocation,
} from './loaders/builder.ts';
export {
  MESSAGE_SET_LIMIT,
  SINCE_LAST_RUN_FIRST_MS,
  SINCE_LAST_RUN_MAX_MS,
  sinceLastRunWindow,
} from './loaders/message-set.ts';
export { SEARCH_THREAD_LIMIT } from './loaders/search.ts';
export { THREAD_DRAFT_LIMIT } from './loaders/thread.ts';

export interface LoadedContext {
  /** Prompt sections, in spec order. */
  blocks: string[];
  /** What was read (message and thread ids with provider identities), for the run. */
  refs: RunInputRef[];
  /**
   * Reference tag (without brackets) → citation: the registry's map, so tags tools add later
   * (`citations.tag`) resolve too.
   */
  citable: ReadonlyMap<string, Citation>;
  /** The run's citation registry (context tags first; tools add theirs). */
  citations: CitationRegistry;
  /** Facts about the context the model and the user may need (left out, unavailable). */
  notes: string[];
  /** `messageSet { sinceLastRun }`: the period covered. */
  period: { start: Date; end: Date } | null;
  thread: LoadedThread | null;
  availability: CalendarAvailability | null;
}

/** Runs the skill's context loaders in order. */
export async function loadContext(input: LoadContextInput): Promise<LoadedContext> {
  const builder = new ContextBuilder(input.trust, input.citations ?? new CitationRegistry());
  for (const spec of input.specs) await loaderOf(spec)(spec, input, builder);
  if (builder.withoutBody > 0) {
    builder.notes.push(
      `${builder.withoutBody} messages had no stored body; only their snippet was used.`,
    );
  }
  return {
    blocks: builder.blocks,
    refs: builder.refs,
    citable: builder.citations.citable,
    citations: builder.citations,
    notes: builder.notes,
    period: builder.period,
    thread: builder.thread,
    availability: builder.availability,
  };
}

/** Citations for the reference tags in `text` (unknown tags are ignored), in order of use. */
export function citationsIn(text: string, citable: ReadonlyMap<string, Citation>): Citation[] {
  const out: Citation[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/\[([mte]\d{1,4})\]/g)) {
    const tag = match[1]!;
    const citation = citable.get(tag);
    if (!citation || seen.has(tag)) continue;
    seen.add(tag);
    out.push(citation);
  }
  return out;
}
