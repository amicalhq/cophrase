// SPDX-License-Identifier: AGPL-3.0-only

// A `json` skill's output schema (the contract's JSON Schema subset, `SkillOutputSchema`) as a
// Zod validator for the structured call: objects with their properties (the `required` ones
// required, the rest optional), arrays of their items, strings, numbers, integers and booleans,
// enums, descriptions. The schema was checked against the contract limits when it was stored.
//
// The answer is bounded too: arrays of at most `JSON_OUTPUT_LIMITS.arrayItems` items, strings of
// at most `stringChars` characters, and the whole answer at most `bytes` of JSON (checked by the
// caller, `jsonOutputTooLarge`); a larger answer fails the run like any mismatch.
import type { OutputSchemaNode } from '@cophrase/contracts';
import { z } from 'zod';

export const JSON_OUTPUT_LIMITS = {
  arrayItems: 100,
  stringChars: 4_000,
  /** UTF-8 bytes of the serialized answer. */
  bytes: 32_768,
} as const;

/** Whether a parsed answer is over `JSON_OUTPUT_LIMITS.bytes` serialized. */
export function jsonOutputTooLarge(value: unknown): boolean {
  return new TextEncoder().encode(JSON.stringify(value)).length > JSON_OUTPUT_LIMITS.bytes;
}

export function zodOfOutputSchema(node: OutputSchemaNode): z.ZodType {
  let out: z.ZodType;
  switch (node.type) {
    case 'object': {
      const required = new Set(node.required ?? []);
      const shape: Record<string, z.ZodType> = {};
      for (const [key, child] of Object.entries(node.properties ?? {})) {
        const inner = zodOfOutputSchema(child);
        shape[key] = required.has(key) ? inner : inner.optional();
      }
      out = z.object(shape);
      break;
    }
    case 'array':
      out = z
        .array(node.items ? zodOfOutputSchema(node.items) : z.unknown())
        .max(JSON_OUTPUT_LIMITS.arrayItems);
      break;
    case 'string':
      out = node.enum
        ? z.enum(node.enum.map(String) as [string, ...string[]])
        : z.string().max(JSON_OUTPUT_LIMITS.stringChars);
      break;
    case 'number':
    case 'integer': {
      const base = node.type === 'integer' ? z.number().int() : z.number();
      const values = (node.enum ?? []).filter((v): v is number => typeof v === 'number');
      out =
        values.length > 0
          ? base.refine((v) => values.includes(v), `Expected one of ${values.join(', ')}`)
          : base;
      break;
    }
    case 'boolean':
      out = z.boolean();
      break;
  }
  return node.description ? out.describe(node.description) : out;
}
