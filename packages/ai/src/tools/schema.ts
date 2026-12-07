// SPDX-License-Identifier: AGPL-3.0-only

// Input schemas a model can see: tool inputs are sent to the vendor as JSON Schema, so they use
// only representable types (a custom Zod type such as `idSchema` cannot be converted).
import { isId, type Id, type IdPrefix } from '@cophrase/ids';
import { z } from 'zod';

/** An id of `prefix` as a JSON-Schema string pattern, checked exactly like `idSchema`. */
export function toolId<P extends IdPrefix>(prefix: P): z.ZodType<Id<P>, string> {
  const pattern = new RegExp(`^${prefix}_[0-7][0-9a-hjkmnp-tv-z]{25}$`);
  return z
    .string()
    .regex(pattern, `Expected a ${prefix}_ id`)
    .refine((value): value is Id<P> => isId(value, prefix), `Expected a ${prefix}_ id`);
}
