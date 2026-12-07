// SPDX-License-Identifier: AGPL-3.0-only

// Strict structured outputs: every schema a structured call asks of a model is in the strict form
// providers with strict structured outputs accept (every node typed, objects closed with every
// property required, optional as nullable, no validation keywords), and the answer to it is
// restored to the original shape and still checked by the caller's schema. Pure: no database.
// The feature suites (compile, custom skills, extract action items, memories, classify) check the
// same on the schema as it reaches the mock model, through `expectStrictSchemas`.
import { SkillActions, type OutputSchemaNode } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { SkillActionsRequest } from '../src/automations/steps/actions.ts';
import { CompileAnswer, CompileAnswerShape, finishAnswer } from '../src/compile/index.ts';
import { MemoriesAnswer, StyleAnswer } from '../src/memories/extract.ts';
import {
  CLASSIFY_OUTPUT_SCHEMA,
  restoreOptional,
  strictJsonSchema,
  strictOutput,
  strictSchemaProblems,
  zodJsonSchema,
} from '../src/runtime/index.ts';
import { ACTION_ITEMS_SCHEMA } from '../src/skills/builtins/extract-actions.ts';
import { zodOfOutputSchema } from '../src/skills/json-schema.ts';
import { parseSkillFile } from '../src/skills/skill-md/format.ts';

/** A `json` skill schema as a `SKILL.md` import brings it: optional fields, nesting, enums. */
const IMPORTED_SKILL = `---
name: Trip facts
cophrase:
  output: json
  outputSchema:
    type: object
    required: [destination]
    properties:
      destination: { type: string }
      nights: { type: integer, enum: [1, 2, 3] }
      cost: { type: number }
      refundable: { type: boolean }
      travellers:
        type: array
        items:
          type: object
          required: [name]
          properties:
            name: { type: string }
            role: { type: string, enum: [lead, guest] }
---
Pull the trip facts out of the thread.
`;
const importedSchema = parseSkillFile(IMPORTED_SKILL).config.outputSchema as OutputSchemaNode;

/** Every schema a structured call asks a model, by caller. */
const MODEL_SCHEMAS: [string, z.ZodType][] = [
  ['compile_rule (CompileAnswerShape)', CompileAnswerShape],
  ['actions skills (SkillActionsRequest)', SkillActionsRequest],
  ['extract_actions (ACTION_ITEMS_SCHEMA)', zodOfOutputSchema(ACTION_ITEMS_SCHEMA)],
  ['an imported json skill', zodOfOutputSchema(importedSchema)],
  ['writing style extraction', StyleAnswer],
  ['memory extraction', MemoriesAnswer],
];

describe('strict structured output schemas', () => {
  it.each(MODEL_SCHEMAS)('asks %s in the strict form', (_name, schema) => {
    expect(strictSchemaProblems(strictJsonSchema(zodJsonSchema(schema)))).toEqual([]);
  });

  it('writes the classify schema in the strict form by hand', () => {
    expect(strictSchemaProblems(CLASSIFY_OUTPUT_SCHEMA)).toEqual([]);
  });

  it('finds what a strict provider refuses in the schemas as they were', () => {
    // Optional fields (actions), untyped open parts (the compile answer), optional properties.
    expect(strictSchemaProblems(zodJsonSchema(SkillActionsRequest))).toEqual(
      expect.arrayContaining([expect.stringMatching(/labelId: not required/)]),
    );
    expect(strictSchemaProblems(zodJsonSchema(CompileAnswer))).toEqual(
      expect.arrayContaining([expect.stringMatching(/additionalProperties/)]),
    );
    expect(strictSchemaProblems(zodJsonSchema(zodOfOutputSchema(ACTION_ITEMS_SCHEMA)))).toEqual(
      expect.arrayContaining([expect.stringMatching(/due: not required/)]),
    );
    expect(strictSchemaProblems({ type: 'object', properties: { x: {} } })).toEqual(
      expect.arrayContaining(['$: additionalProperties', '$.x: not required', '$.x: no type']),
    );
  });

  it('makes optional properties nullable and drops validation keywords', () => {
    const strict = strictJsonSchema(
      zodJsonSchema(
        z.object({
          name: z.string().min(1).max(10),
          note: z.string().optional(),
          flag: z.boolean().default(false),
          kept: z.string().nullable(),
        }),
      ),
    );
    expect(strict).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['name', 'note', 'flag', 'kept'],
      properties: {
        name: { type: 'string' },
        note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        flag: { anyOf: [{ type: 'boolean' }, { type: 'null' }] },
        // Already nullable: left as it is.
        kept: { type: ['string', 'null'] },
      },
    });
    expect(JSON.stringify(strict)).not.toMatch(/minLength|maxLength|default|\$schema/);
  });

  it('closes a record (its open properties have no strict form)', () => {
    const strict = strictJsonSchema(
      zodJsonSchema(z.object({ settings: z.record(z.string(), z.json()) })),
    );
    expect(strict.properties).toEqual({
      settings: { type: 'object', properties: {}, required: [], additionalProperties: false },
    });
    expect(strict.definitions).toBeUndefined();
    expect(strictSchemaProblems(strict)).toEqual([]);
  });

  it('restores an answer: a null an optional field could not take is left out, at any depth', () => {
    const shape = z.object({
      note: z.string().optional(),
      kept: z.string().nullable(),
      items: z.array(z.object({ text: z.string(), due: z.string().optional() })),
      step: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('snooze'), forMinutes: z.number().optional() }),
        z.object({ kind: z.literal('notify'), text: z.string().optional() }),
      ]),
    });
    expect(
      restoreOptional(
        {
          note: null,
          kept: null,
          items: [
            { text: 'a', due: null },
            { text: 'b', due: '2026-11-07' },
          ],
          step: { kind: 'notify', text: null },
        },
        zodJsonSchema(shape),
      ),
    ).toEqual({
      kept: null,
      items: [{ text: 'a' }, { text: 'b', due: '2026-11-07' }],
      step: { kind: 'notify' },
    });
  });

  it('parses an actions answer as a strict model sends it, and the contract still applies', () => {
    const output = strictOutput(SkillActionsRequest);
    const answer = {
      actions: [
        {
          kind: 'archive',
          reason: 'Handled',
          labelId: null,
          forMinutes: null,
          untilTime: null,
          afterDays: null,
          ifNoReply: null,
          text: null,
        },
        {
          kind: 'snooze',
          reason: 'Later',
          labelId: null,
          forMinutes: 60,
          untilTime: null,
          afterDays: null,
          ifNoReply: null,
          text: null,
        },
      ],
    };
    const parsed = output.validate!(answer) as { success: true; value: unknown };
    expect(parsed.success).toBe(true);
    expect(SkillActions.parse(parsed.value)).toEqual({
      actions: [
        { kind: 'archive', reason: 'Handled' },
        { kind: 'snooze', reason: 'Later', forMinutes: 60 },
      ],
    });
  });

  it('compiles a rule from an answer as a strict model sends it', () => {
    const output = strictOutput(CompileAnswer, CompileAnswerShape);
    const labelId = newId('lbl');
    const answer = {
      refused: null,
      notes: [],
      draft: {
        name: 'Receipts',
        trigger: { kind: 'mail.received' },
        conditions: [{ kind: 'subjectContains', value: 'receipt', negated: null }],
        steps: [
          { kind: 'label', labelId },
          { kind: 'setReminder', afterDays: 2, ifNoReply: null },
          { kind: 'notify', text: null },
        ],
      },
      newLabels: [],
    };
    const parsed = output.validate!(answer) as { success: true; value: CompileAnswer };
    expect(parsed.success).toBe(true);
    const outcome = finishAnswer(parsed.value, {
      labels: [{ id: labelId, name: 'Receipts', kind: 'plain' }],
      tempIds: [],
      endpointIds: [],
    });
    expect(outcome).toMatchObject({
      kind: 'compiled',
      value: {
        draft: {
          conditions: [{ kind: 'subjectContains', value: 'receipt', negated: false }],
          steps: [
            { kind: 'label', labelId },
            { kind: 'setReminder', afterDays: 2, ifNoReply: true },
            { kind: 'notify' },
          ],
        },
      },
    });
  });

  it('fails an answer the caller schema refuses after restoring', () => {
    const output = strictOutput(zodOfOutputSchema(ACTION_ITEMS_SCHEMA));
    expect(output.validate!({ items: [{ text: null, due: null }] })).toMatchObject({
      success: false,
    });
  });
});

describe('structured call sites', () => {
  const root = join(import.meta.dirname, '..', 'src');
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? files(join(dir, entry.name))
        : entry.name.endsWith('.ts')
          ? [join(dir, entry.name)]
          : [],
    );
  const count = (pattern: RegExp) => {
    const found: Record<string, number> = {};
    for (const file of files(root)) {
      const code = readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('//'))
        .join('\n');
      const n = code.match(pattern)?.length ?? 0;
      if (n > 0) found[relative(root, file)] = n;
    }
    return found;
  };

  it('has only the callers whose schemas are checked above', () => {
    // A new structured caller: add its schema to MODEL_SCHEMAS, then here.
    expect(count(/\.structured\(/g)).toEqual({
      'compile/compile.ts': 1,
      'memories/extract.ts': 2,
      'skills/run.ts': 1,
    });
    // Structured output only through `runtime.structured` (strict form) and classify.
    expect(count(/Output\.object\(|generateObject\(|streamObject\(/g)).toEqual({
      'runtime/runtime.ts': 2,
    });
  });
});
