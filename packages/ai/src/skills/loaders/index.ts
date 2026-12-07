// SPDX-License-Identifier: AGPL-3.0-only

// The context loader registry: one loader per `ContextSpec` kind, each in its own file. Typed over
// every kind, so a kind added to the contract fails to compile until it has a loader here.
import type { ContextSpec } from '@cophrase/contracts';
import { availabilityLoader } from './availability.ts';
import type { ContextLoader } from './builder.ts';
import { calendarTodayLoader } from './calendar-today.ts';
import { eventThreadsLoader } from './event-threads.ts';
import { eventLoader } from './event.ts';
import { messageSetLoader } from './message-set.ts';
import { messageLoader } from './message.ts';
import { searchLoader } from './search.ts';
import { selectionLoader } from './selection.ts';
import { threadLoader } from './thread.ts';

export type ContextLoaderRegistry = { readonly [K in ContextSpec['kind']]: ContextLoader<K> };

export const CONTEXT_LOADERS: ContextLoaderRegistry = {
  thread: threadLoader,
  message: messageLoader,
  messageSet: messageSetLoader,
  search: searchLoader,
  calendarToday: calendarTodayLoader,
  availability: availabilityLoader,
  selection: selectionLoader,
  event: eventLoader,
  eventThreads: eventThreadsLoader,
};

/** The loader of a spec (one cast: TypeScript cannot correlate the kind and the spec). */
export function loaderOf<S extends ContextSpec>(spec: S): ContextLoader<S['kind']> {
  return CONTEXT_LOADERS[spec.kind] as unknown as ContextLoader<S['kind']>;
}
