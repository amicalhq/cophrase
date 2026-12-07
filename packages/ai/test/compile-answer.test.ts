// SPDX-License-Identifier: AGPL-3.0-only

// The checks on a compile answer (`finishAnswer`): what a scripted, even malicious, model answer
// can and cannot turn into. Pure, no database.
import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { CompileAnswer, finishAnswer, type CompileEnvironment } from '../src/compile/index.ts';

const aiLabel = (instruction: string) => ({
  kind: 'ai' as const,
  instruction,
  threshold: 0.7,
  examples: [],
  appliesTo: 'received' as const,
});

const answer = (overrides: Record<string, unknown>) => ({
  refused: null,
  notes: [],
  draft: null,
  newLabels: [],
  ...overrides,
});

describe('finishAnswer', () => {
  const tempIds = Array.from({ length: 5 }, () => newId('lbl') as string);
  const existing = newId('lbl');
  const endpoint = newId('awh');
  const env: CompileEnvironment = {
    labels: [{ id: existing, name: 'Receipts', kind: 'plain' }],
    tempIds,
    endpointIds: [endpoint],
  };
  const parse = (value: unknown) => CompileAnswer.parse(value);
  const draft = (steps: unknown[], extra: Record<string, unknown> = {}) => ({
    name: 'Rule',
    trigger: { kind: 'mail.received' },
    conditions: [],
    steps,
    ...extra,
  });

  it('accepts a webhook to a registered endpoint and never opts into content', () => {
    const outcome = finishAnswer(
      parse(
        answer({ draft: draft([{ kind: 'webhook', endpointId: endpoint, includeContent: true }]) }),
      ),
      env,
    );
    expect(outcome.kind).toBe('compiled');
    expect(outcome.kind === 'compiled' && outcome.value.draft.steps).toEqual([
      { kind: 'webhook', endpointId: endpoint, includeContent: false },
    ]);
  });

  it('refuses a webhook to an endpoint the user did not register', () => {
    const outcome = finishAnswer(
      parse(answer({ draft: draft([{ kind: 'webhook', endpointId: newId('awh') }]) })),
      env,
    );
    expect(outcome).toMatchObject({ kind: 'refused', refused: 'unsupported_step' });
  });

  it('refuses any step outside the registry, even next to valid ones', () => {
    for (const kind of ['send', 'forward', 'delete', 'reply', 'http']) {
      const outcome = finishAnswer(
        parse(answer({ draft: draft([{ kind: 'archive' }, { kind, to: 'x@example.com' }]) })),
        env,
      );
      expect(outcome).toMatchObject({ kind: 'refused', refused: 'unsupported_step' });
    }
  });

  it('keeps a model-set mode out of the draft', () => {
    const outcome = finishAnswer(
      parse(answer({ draft: draft([{ kind: 'archive' }], { mode: 'auto' }) })),
      env,
    );
    expect(outcome.kind === 'compiled' && outcome.value.draft.mode).toBe('suggest');
  });

  it('drops conditions on a trigger that has no message', () => {
    const outcome = finishAnswer(
      parse(
        answer({
          draft: draft([{ kind: 'archive' }], {
            trigger: { kind: 'manual' },
            conditions: [{ kind: 'listMail' }],
          }),
        }),
      ),
      env,
    );
    expect(outcome.kind === 'compiled' && outcome.value.draft.conditions).toEqual([]);
  });

  it('refuses an unknown label id and rejects an unallotted tempId', () => {
    expect(
      finishAnswer(
        parse(answer({ draft: draft([{ kind: 'label', labelId: newId('lbl') }]) })),
        env,
      ),
    ).toMatchObject({ kind: 'refused' });
    const stray = newId('lbl');
    expect(
      finishAnswer(
        parse(
          answer({
            draft: draft([{ kind: 'label', labelId: stray }]),
            newLabels: [{ tempId: stray, name: 'Mine', definition: aiLabel('x') }],
          }),
        ),
        env,
      ),
    ).toMatchObject({ kind: 'invalid' });
  });

  it('rejects a new label named like an existing one', () => {
    const outcome = finishAnswer(
      parse(
        answer({
          draft: draft([{ kind: 'label', labelId: tempIds[0] }]),
          newLabels: [{ tempId: tempIds[0], name: 'receipts', definition: aiLabel('x') }],
        }),
      ),
      env,
    );
    expect(outcome).toMatchObject({ kind: 'invalid' });
  });

  it('drops a new label nothing uses', () => {
    const outcome = finishAnswer(
      parse(
        answer({
          draft: draft([{ kind: 'label', labelId: tempIds[0] }]),
          newLabels: [
            { tempId: tempIds[0], name: 'Used', definition: aiLabel('a') },
            { tempId: tempIds[1], name: 'Unused', definition: aiLabel('b') },
          ],
        }),
      ),
      env,
    );
    expect(outcome.kind === 'compiled' && outcome.value.newLabels.map((l) => l.name)).toEqual([
      'Used',
    ]);
  });

  it('is invalid with neither a draft nor a refusal', () => {
    expect(finishAnswer(parse(answer({})), env)).toMatchObject({ kind: 'invalid' });
  });

  it('refuses when the model refuses, even with a draft', () => {
    const outcome = finishAnswer(
      parse(answer({ refused: 'not_an_automation', draft: draft([{ kind: 'archive' }]) })),
      env,
    );
    expect(outcome).toMatchObject({ kind: 'refused', refused: 'not_an_automation' });
    expect(outcome.kind === 'refused' && outcome.notes.length).toBeGreaterThan(0);
  });
});
