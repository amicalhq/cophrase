// SPDX-License-Identifier: Apache-2.0

import { idSchema } from '@cophrase/ids';
import { z } from 'zod';

/** The notes example module: the smallest module using commands, the change feed and snapshots. */
export const DEMO_NOTE_ENTITY = 'demo_note';

export const DemoNote = z.object({
  id: idSchema('dmn'),
  organizationId: idSchema('org'),
  text: z.string().max(10_000),
  revision: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DemoNote = z.infer<typeof DemoNote>;

export const DemoNoteCreate = z.object({
  id: idSchema('dmn'),
  text: z.string().min(1).max(10_000),
});
export const DemoNoteUpdate = z.object({
  id: idSchema('dmn'),
  text: z.string().min(1).max(10_000),
});
export const DemoNoteDelete = z.object({ id: idSchema('dmn') });

export const DEMO_COMMANDS = {
  create: 'demo_note.create',
  update: 'demo_note.update',
  delete: 'demo_note.delete',
} as const;
