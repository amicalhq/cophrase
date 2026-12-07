// SPDX-License-Identifier: AGPL-3.0-only

// The shape asked of the model for `compile_rule`, and the checks that turn its answer into a
// `CompileAutomationResult` or a refusal. Pure: no database, no model. The checks that need the
// database (`checkDefinition`) run afterwards in `compile.ts`.
//
// What the model may produce is narrower than what it is asked for: it never chooses the mode
// (always `suggest`), never opts into content for a webhook, never references a label or an
// endpoint it was not shown, and a step kind outside the registry (a send, a delete, a forward)
// refuses the whole rule instead of being dropped.
import {
  AutomationStep,
  AutomationTrigger,
  CLASSIFY_QUESTION_TOKENS,
  classifyQuestionTokens,
  CompiledNewLabel,
  CompileRefusal,
  LabelDefinition,
  MAX_AI_LABELS,
  MAX_AUTOMATION_STEPS,
  MAX_CONDITIONS,
  MessageCondition,
  type CompiledAutomation,
} from '@cophrase/contracts';
import { z } from 'zod';
import { STEP_KINDS } from '../automations/step-kinds.ts';

type Refusal = z.infer<typeof CompileRefusal>;

/** A step the model made up (not in the registry) parses here so it can refuse the rule. */
const ModelStep = z.union([AutomationStep, z.looseObject({ kind: z.string() })]);

const ModelDraft = z.object({
  name: z.string().trim().min(1).max(120),
  trigger: AutomationTrigger,
  conditions: z.array(MessageCondition).max(MAX_CONDITIONS),
  steps: z.array(ModelStep).min(1).max(MAX_AUTOMATION_STEPS),
});

const StrictAnswer = z.object({
  refused: CompileRefusal.nullable(),
  notes: z.array(z.string().max(300)).max(10),
  draft: ModelDraft.nullable(),
  newLabels: z.array(CompiledNewLabel).max(5),
});

const Part = z.looseObject({ kind: z.string() });

/**
 * The shape asked of the model: the contract's trigger, condition, step and label definition
 * shapes (ids as strings, an AI label without examples), plus a step of any other kind so the
 * model can name a step that does not exist (which refuses the rule). The runtime sends its
 * strict form (`strict-schema.ts`): limits and refinements are not in it.
 */
export const CompileAnswerShape = z.object({
  refused: CompileRefusal.nullable(),
  notes: z.array(z.string()),
  draft: z
    .object({
      name: z.string(),
      trigger: AutomationTrigger,
      conditions: z.array(MessageCondition),
      steps: z.array(z.union([AutomationStep, z.object({ kind: z.string() })])),
    })
    .nullable(),
  newLabels: z.array(
    z.object({
      tempId: z.string(),
      name: z.string(),
      definition: z.discriminatedUnion('kind', [
        LabelDefinition.options[0],
        LabelDefinition.options[1].omit({ examples: true }),
      ]),
    }),
  ),
});

const isNode = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Narrows the JSON schema of `CompileAnswerShape` so the model can only pick real ids: every
 * `labelId` is an `enum` of the user's usable app labels and the allotted new temp ids, every
 * `tempId` one of the allotted ids, every `endpointId` one of the user's endpoints. (Ids are
 * plain strings in the strict form; without an enum the model sometimes writes stray JSON
 * punctuation into one.) An empty list adds no enum (an empty enum is not a valid schema); the
 * checks in `finishAnswer` still run on whatever comes back.
 */
export function constrainCompileIds(
  schema: Record<string, unknown>,
  env: CompileEnvironment,
): Record<string, unknown> {
  const labelIds = [...new Set([...env.labels.map((label) => label.id), ...env.tempIds])];
  const allowed: Record<string, readonly string[]> = {
    labelId: labelIds,
    tempId: [...env.tempIds],
    endpointId: [...env.endpointIds],
  };
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!isNode(node)) return node;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === 'properties' && isNode(value)) {
        out[key] = Object.fromEntries(
          Object.entries(value).map(([name, child]) => {
            const ids = allowed[name];
            const narrowed = walk(child);
            return [
              name,
              ids && ids.length > 0 && isNode(narrowed)
                ? { ...narrowed, enum: [...ids] }
                : narrowed,
            ];
          }),
        );
      } else out[key] = walk(value);
    }
    return out;
  };
  return walk(schema) as Record<string, unknown>;
}

/**
 * How the answer is parsed: structure only. The contract schemas (ids are custom types) are
 * applied afterwards by `finishAnswer`, which reports a mismatch as an invalid draft.
 */
export const CompileAnswer = z.object({
  /** Set when the sentence cannot become an automation; `draft` is then null. */
  refused: CompileRefusal.nullable(),
  notes: z.array(z.string().max(300)).max(10),
  draft: z
    .object({
      name: z.string(),
      trigger: Part,
      conditions: z.array(Part),
      steps: z.array(Part),
    })
    .nullable(),
  newLabels: z.array(
    z.object({
      tempId: z.string(),
      name: z.string(),
      definition: Part,
    }),
  ),
});
export type CompileAnswer = z.infer<typeof CompileAnswer>;

/** What the answer is checked against: only what the user's own data offers. */
export interface CompileEnvironment {
  /** The user's and the organization's app labels. */
  labels: readonly {
    id: string;
    name: string;
    kind: 'ai' | 'filter' | 'plain';
    /** AI labels: the question the labeling pass asks (counts toward its token cap). */
    instruction?: string;
  }[];
  /** Ids the task allotted to new labels (`CompiledNewLabel.tempId`); no others are accepted. */
  tempIds: readonly string[];
  /** The user's registered webhook endpoints. */
  endpointIds: readonly string[];
}

export type CompileOutcome =
  | {
      kind: 'compiled';
      value: CompiledAutomation;
      /** Label ids that do not exist yet (the editor creates them before saving). */
      pendingLabelIds: readonly string[];
    }
  | { kind: 'refused'; refused: Refusal; notes: string[] }
  | { kind: 'invalid'; reason: string };

const DEFAULT_REFUSAL_NOTE: Record<Refusal, string> = {
  not_an_automation: 'That does not describe a rule. Say what should happen to which mail.',
  needs_ai_condition: 'Describe the kind of mail as a label first, then use the label in a rule.',
  unsupported_step: 'Automations can label, archive, snooze, mark read, star, remind or notify.',
};

function refuse(refused: Refusal, notes: readonly string[]): CompileOutcome {
  return {
    kind: 'refused',
    refused,
    notes: notes.length > 0 ? notes.slice(0, 10) : [DEFAULT_REFUSAL_NOTE[refused]],
  };
}

const invalid = (reason: string): CompileOutcome => ({ kind: 'invalid', reason });

function clip(text: string): string {
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

/** Every label id a draft points at. */
function labelIdsOf(
  conditions: readonly MessageCondition[],
  steps: readonly AutomationStep[],
): string[] {
  const ids: string[] = [];
  for (const condition of conditions) if (condition.kind === 'label') ids.push(condition.labelId);
  for (const step of steps) if (step.kind === 'label') ids.push(step.labelId);
  return ids;
}

export function finishAnswer(raw: CompileAnswer, env: CompileEnvironment): CompileOutcome {
  if (raw.refused) return refuse(raw.refused, raw.notes.slice(0, 10));
  if (!raw.draft) return invalid('The answer had neither a rule nor a reason to refuse.');
  const strict = StrictAnswer.safeParse(raw);
  if (!strict.success) return invalid('The answer did not match the automation format.');
  const answer = strict.data;
  const draft = answer.draft;
  if (!draft) return invalid('The answer had neither a rule nor a reason to refuse.');
  const notes = [...answer.notes];

  // Steps: a kind outside the registry (send, delete, forward, ...) refuses the whole rule.
  const registry = new Set(Object.keys(STEP_KINDS));
  const unknown = draft.steps.filter((step) => !registry.has(step.kind));
  if (unknown.length > 0) {
    const kinds = [...new Set(unknown.map((step) => step.kind))].join(', ');
    return refuse('unsupported_step', [
      ...notes,
      clip(`Automations cannot do "${kinds}". They never send, delete or forward mail.`),
    ]);
  }
  const steps: AutomationStep[] = [];
  for (const step of draft.steps) {
    const parsed = AutomationStep.safeParse(step);
    if (!parsed.success) return invalid(`A "${step.kind}" step is not valid.`);
    steps.push(parsed.data);
  }

  // Conditions apply to the triggering message of a mail trigger only.
  let conditions = [...draft.conditions];
  const mailTrigger = draft.trigger.kind === 'mail.received' || draft.trigger.kind === 'mail.sent';
  if (!mailTrigger && conditions.length > 0) {
    conditions = [];
    notes.push('Conditions apply to mail triggers only, so they were left out.');
  }

  // Webhooks: only an endpoint the user registered, and ids and metadata only.
  const endpoints = new Set(env.endpointIds);
  for (const [index, step] of steps.entries()) {
    if (step.kind !== 'webhook') continue;
    if (!endpoints.has(step.endpointId)) {
      return refuse('unsupported_step', [
        ...notes,
        'A webhook step needs one of your registered endpoints. Register the endpoint first.',
      ]);
    }
    if (step.includeContent) {
      steps[index] = { ...step, includeContent: false };
      notes.push(
        'The webhook sends ids and metadata only. Turn on content in the editor to share it.',
      );
    }
  }

  // New labels: only the ids the task allotted, each named uniquely, within the limits.
  const allotted = new Set(env.tempIds);
  const newLabels = answer.newLabels.map((label) => ({
    ...label,
    name: label.name.trim(),
    definition:
      label.definition.kind === 'ai' ? { ...label.definition, examples: [] } : label.definition,
  }));
  const seen = new Set<string>();
  const names = new Set(env.labels.map((label) => label.name.trim().toLowerCase()));
  for (const label of newLabels) {
    if (!allotted.has(label.tempId) || seen.has(label.tempId)) {
      return invalid('A new label used an id that was not allotted.');
    }
    seen.add(label.tempId);
    const name = label.name.toLowerCase();
    if (names.has(name)) return invalid(`A label named "${label.name}" already exists.`);
    names.add(name);
  }
  // The labels the rule needs: those it uses, and those a needed filter label matches on.
  const byTemp = new Map<string, (typeof newLabels)[number]>(
    newLabels.map((label) => [label.tempId, label]),
  );
  const used = new Set(labelIdsOf(conditions, steps));
  const matchIds = (label: (typeof newLabels)[number]): string[] =>
    label.definition.kind === 'filter'
      ? label.definition.match.flatMap((c) => (c.kind === 'label' ? [c.labelId] : []))
      : [];
  const pending = [...used];
  while (pending.length > 0) {
    const label = byTemp.get(pending.pop()!);
    if (!label) continue;
    for (const id of matchIds(label)) {
      if (id === label.tempId) return invalid('A new label cannot match on itself.');
      if (!used.has(id)) {
        used.add(id);
        pending.push(id);
      }
    }
  }
  const kept = newLabels.filter((label) => used.has(label.tempId));
  if (kept.length < newLabels.length) notes.push('A label the rule does not use was left out.');

  // Every label the rule uses (in conditions, steps and new filter labels) is one of the user's
  // app labels or a new one it declares.
  const usable = new Set([...env.labels.map((label) => label.id), ...kept.map((l) => l.tempId)]);
  for (const id of used) {
    if (!usable.has(id)) {
      return refuse('unsupported_step', [
        ...notes,
        'The rule uses a label that is not one of your labels. Provider labels cannot be used here.',
      ]);
    }
  }

  const newAi = kept.flatMap((label) =>
    label.definition.kind === 'ai'
      ? [{ name: label.name, instruction: label.definition.instruction }]
      : [],
  );
  const existingAi = env.labels.flatMap((label) =>
    label.kind === 'ai' ? [{ name: label.name, instruction: label.instruction ?? '' }] : [],
  );
  if (existingAi.length + newAi.length > MAX_AI_LABELS) {
    return invalid(`This would pass the limit of ${MAX_AI_LABELS} AI labels.`);
  }
  if (
    newAi.length > 0 &&
    classifyQuestionTokens([...existingAi, ...newAi]) > CLASSIFY_QUESTION_TOKENS
  ) {
    return invalid('The new AI labels are too long.');
  }

  return {
    kind: 'compiled',
    value: {
      draft: {
        name: draft.name,
        enabled: true,
        trigger: draft.trigger,
        conditions,
        steps,
        mode: 'suggest',
      },
      newLabels: kept,
      notes: notes.slice(0, 10).map(clip),
    },
    pendingLabelIds: kept.map((label) => label.tempId),
  };
}
