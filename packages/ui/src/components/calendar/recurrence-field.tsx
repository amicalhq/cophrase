// SPDX-License-Identifier: AGPL-3.0-only

// The recurrence editor, limited to rules both providers can store (Microsoft Graph's pattern
// subset): quick presets, and a custom panel for every, days, monthly position and the end.
// The rule model and its validation come from the app (see `@cophrase/client` recurrence).
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { Input } from '../ui/input.tsx';
import { NativeSelect } from './native-select.tsx';

export type RecurrenceDay = 'SU' | 'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA';
export type RecurrenceOrdinal = 1 | 2 | 3 | 4 | -1;
type On =
  | { kind: 'day'; day: number }
  | { kind: 'weekday'; ordinal: RecurrenceOrdinal; day: RecurrenceDay };
export type RecurrenceEndValue =
  { kind: 'never' } | { kind: 'until'; date: string } | { kind: 'count'; count: number };
export type RecurrenceRuleValue =
  | { freq: 'daily'; interval: number; end: RecurrenceEndValue }
  | { freq: 'weekly'; interval: number; days: RecurrenceDay[]; end: RecurrenceEndValue }
  | { freq: 'monthly'; interval: number; on: On; end: RecurrenceEndValue }
  | { freq: 'yearly'; interval: number; month: number; on: On; end: RecurrenceEndValue };

export interface RecurrencePresetValue {
  id: string;
  label: string;
  rule: RecurrenceRuleValue | null;
}

export interface RecurrenceFieldProps {
  value: RecurrenceRuleValue | null;
  /** `YYYY-MM-DD` of the first occurrence. */
  startDate: string;
  presets: readonly RecurrencePresetValue[];
  describe: (rule: RecurrenceRuleValue) => string;
  /** An error for the rule at this start, or null. */
  validate: (rule: RecurrenceRuleValue) => string | null;
  onChange: (rule: RecurrenceRuleValue | null) => void;
  /** False: the series' rule is outside what can be edited here (shown as text). */
  editable?: boolean;
  readOnlyText?: string | null;
}

const DAYS: { id: RecurrenceDay; short: string; label: string }[] = [
  { id: 'SU', short: 'S', label: 'Sunday' },
  { id: 'MO', short: 'M', label: 'Monday' },
  { id: 'TU', short: 'T', label: 'Tuesday' },
  { id: 'WE', short: 'W', label: 'Wednesday' },
  { id: 'TH', short: 'T', label: 'Thursday' },
  { id: 'FR', short: 'F', label: 'Friday' },
  { id: 'SA', short: 'S', label: 'Saturday' },
];
const ORDINAL_WORDS: Record<string, string> = {
  '1': 'first',
  '2': 'second',
  '3': 'third',
  '4': 'fourth',
  '-1': 'last',
};

function startFacts(date: string) {
  const d = new Date(`${date}T00:00:00Z`);
  const dom = d.getUTCDate();
  const daysInMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  const nth = Math.ceil(dom / 7);
  return {
    dom,
    month: d.getUTCMonth() + 1,
    day: DAYS[d.getUTCDay()]!.id,
    ordinal: (nth >= 5 ? -1 : nth) as RecurrenceOrdinal,
    isLast: dom === daysInMonth,
    lastWeek: dom + 7 > daysInMonth,
  };
}

function withFreq(
  rule: RecurrenceRuleValue,
  freq: RecurrenceRuleValue['freq'],
  date: string,
): RecurrenceRuleValue {
  const f = startFacts(date);
  const base = { interval: rule.interval, end: rule.end };
  const on: On =
    f.dom <= 28
      ? { kind: 'day', day: f.dom }
      : f.isLast
        ? { kind: 'day', day: -1 }
        : { kind: 'weekday', ordinal: f.ordinal, day: f.day };
  switch (freq) {
    case 'daily':
      return { freq, ...base };
    case 'weekly':
      return { freq, ...base, days: rule.freq === 'weekly' ? rule.days : [f.day] };
    case 'monthly':
      return {
        freq,
        ...base,
        on: rule.freq === 'monthly' || rule.freq === 'yearly' ? rule.on : on,
      };
    case 'yearly':
      return {
        freq,
        ...base,
        month: f.month,
        on: rule.freq === 'monthly' || rule.freq === 'yearly' ? rule.on : on,
      };
  }
}

export function RecurrenceField({
  value,
  startDate,
  presets,
  describe,
  validate,
  onChange,
  editable = true,
  readOnlyText,
}: RecurrenceFieldProps) {
  const id = React.useId();
  const matching = value
    ? presets.find((p) => p.rule && describe(p.rule) === describe(value))
    : presets.find((p) => !p.rule);
  const [custom, setCustom] = React.useState(() => value !== null && !matching);
  const selected = custom ? 'custom' : (matching?.id ?? 'custom');
  const error = value ? validate(value) : null;
  const facts = startFacts(startDate);

  if (!editable) {
    return (
      <p className="px-2 py-1.5 text-ui text-fg-secondary" data-testid="recurrence-readonly">
        {readOnlyText ?? 'Repeats (edit in the provider’s calendar)'}
      </p>
    );
  }

  const set = (next: RecurrenceRuleValue) => onChange(next);
  return (
    <div className="flex flex-col gap-2">
      <NativeSelect
        variant="quiet"
        className="self-start"
        aria-label="Repeat"
        value={selected}
        onChange={(e) => {
          const choice = e.currentTarget.value;
          if (choice === 'custom') {
            setCustom(true);
            onChange(
              value ?? { freq: 'weekly', interval: 1, days: [facts.day], end: { kind: 'never' } },
            );
            return;
          }
          setCustom(false);
          onChange(presets.find((p) => p.id === choice)?.rule ?? null);
        }}
      >
        {presets.map((p) => (
          <option key={p.id} value={p.id}>
            {p.label}
          </option>
        ))}
        <option value="custom">Custom…</option>
      </NativeSelect>
      {selected === 'custom' && value ? (
        <fieldset
          className="flex flex-col gap-2 rounded-lg bg-hover/60 p-2.5"
          aria-label="Custom repeat"
        >
          <div className="flex items-center gap-2 text-ui text-fg-secondary">
            <label htmlFor={`${id}-interval`}>Every</label>
            <Input
              id={`${id}-interval`}
              type="number"
              min={1}
              max={99}
              className="w-16"
              value={value.interval}
              onChange={(e) => set({ ...value, interval: Number(e.currentTarget.value) || 0 })}
            />
            <NativeSelect
              aria-label="Repeat unit"
              value={value.freq}
              onChange={(e) =>
                set(
                  withFreq(value, e.currentTarget.value as RecurrenceRuleValue['freq'], startDate),
                )
              }
            >
              <option value="daily">{value.interval === 1 ? 'day' : 'days'}</option>
              <option value="weekly">{value.interval === 1 ? 'week' : 'weeks'}</option>
              <option value="monthly">{value.interval === 1 ? 'month' : 'months'}</option>
              <option value="yearly">{value.interval === 1 ? 'year' : 'years'}</option>
            </NativeSelect>
          </div>
          {value.freq === 'weekly' ? (
            <div className="flex gap-1" role="group" aria-label="Repeat on">
              {DAYS.map((d) => {
                const on = value.days.includes(d.id);
                return (
                  <button
                    key={d.id}
                    type="button"
                    aria-label={d.label}
                    aria-pressed={on}
                    onClick={() =>
                      set({
                        ...value,
                        days: on ? value.days.filter((x) => x !== d.id) : [...value.days, d.id],
                      })
                    }
                    className={cn(
                      'flex size-7 items-center justify-center rounded-full text-xs outline-none focus-visible:ring-2 focus-visible:ring-focus',
                      on ? 'bg-brand text-primary-foreground' : 'bg-hover text-fg-secondary',
                    )}
                  >
                    {d.short}
                  </button>
                );
              })}
            </div>
          ) : null}
          {value.freq === 'monthly' || value.freq === 'yearly' ? (
            <NativeSelect
              aria-label="Repeat on day"
              value={
                value.on.kind === 'day' ? `day:${value.on.day}` : `weekday:${value.on.ordinal}`
              }
              onChange={(e) => {
                const [kind, n] = e.currentTarget.value.split(':');
                const on: On =
                  kind === 'day'
                    ? { kind: 'day', day: Number(n) }
                    : { kind: 'weekday', ordinal: Number(n) as RecurrenceOrdinal, day: facts.day };
                set({ ...value, on });
              }}
            >
              {facts.dom <= 28 ? (
                <option value={`day:${facts.dom}`}>On day {facts.dom}</option>
              ) : null}
              {facts.isLast ? <option value="day:-1">On the last day</option> : null}
              <option value={`weekday:${facts.ordinal}`}>
                On the {ORDINAL_WORDS[String(facts.ordinal)]}{' '}
                {DAYS.find((d) => d.id === facts.day)!.label}
              </option>
              {facts.lastWeek && facts.ordinal !== -1 ? (
                <option value="weekday:-1">
                  On the last {DAYS.find((d) => d.id === facts.day)!.label}
                </option>
              ) : null}
            </NativeSelect>
          ) : null}
          <div className="flex flex-wrap items-center gap-2 text-ui text-fg-secondary">
            <span>Ends</span>
            <NativeSelect
              aria-label="Ends"
              value={value.end.kind}
              onChange={(e) => {
                const kind = e.currentTarget.value;
                set({
                  ...value,
                  end:
                    kind === 'count'
                      ? { kind: 'count', count: 10 }
                      : kind === 'until'
                        ? { kind: 'until', date: startDate }
                        : { kind: 'never' },
                });
              }}
            >
              <option value="never">Never</option>
              <option value="until">On date</option>
              <option value="count">After</option>
            </NativeSelect>
            {value.end.kind === 'until' ? (
              <Input
                type="date"
                aria-label="End date"
                className="w-40"
                value={value.end.date}
                onChange={(e) =>
                  set({ ...value, end: { kind: 'until', date: e.currentTarget.value } })
                }
              />
            ) : null}
            {value.end.kind === 'count' ? (
              <>
                <Input
                  type="number"
                  aria-label="Occurrences"
                  min={1}
                  className="w-16"
                  value={value.end.count}
                  onChange={(e) =>
                    set({
                      ...value,
                      end: { kind: 'count', count: Number(e.currentTarget.value) || 0 },
                    })
                  }
                />
                <span>times</span>
              </>
            ) : null}
          </div>
          <p className="text-xs text-fg-tertiary">{describe(value)}</p>
        </fieldset>
      ) : null}
      {error ? (
        <p role="alert" className="px-2 text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
