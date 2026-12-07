// SPDX-License-Identifier: AGPL-3.0-only

// The automation editor's steps, in order: label, archive, snooze, mark read, star, remind me,
// notify me, run a skill (built-in or one of the user's automation skills, delivered to the
// thread, a notification or Briefs) and send to a webhook (one of the user's registered
// endpoints, by name; content only when ticked, with a warning). Steps act on the triggering
// message's thread; there is no send step.
import { WEBHOOK_CONTENT_WARNING, WEBHOOK_METADATA_NOTE } from '@cophrase/client';
import {
  MAX_AUTOMATION_STEPS,
  type AiSkill,
  type AutomationStep,
  type WebhookEndpoint,
} from '@cophrase/contracts';
import { Button, buttonVariants, InlineNotice, Input } from '@cophrase/ui';
import { FieldSelect } from '../parts.tsx';
import { IconPlus, IconX } from '@tabler/icons-react';
import { Link } from '@tanstack/react-router';
import { asLink, useSettingsTarget } from '../../workspace/settings-links.ts';

export interface LabelChoice {
  id: string;
  name: string;
  /** Created when the automation is saved (from a compiled rule). */
  pending?: boolean;
}

type StepKind = AutomationStep['kind'];

const STEP_TEXT: Record<StepKind, string> = {
  label: 'Add a label',
  archive: 'Archive',
  snooze: 'Snooze',
  markRead: 'Mark as read',
  star: 'Star',
  setReminder: 'Remind me if no reply',
  notify: 'Notify me',
  runSkill: 'Run a skill',
  webhook: 'Send to a webhook',
};

const BUILT_IN_STEP_SKILLS: readonly { key: string; name: string }[] = [
  { key: 'draft_reply', name: 'Draft reply' },
  { key: 'summarize', name: 'Summarize' },
  { key: 'brief', name: 'Brief' },
  { key: 'meeting_prep', name: 'Meeting prep' },
];

function defaultStep(kind: StepKind, ctx: StepContext): AutomationStep | null {
  switch (kind) {
    case 'label':
      return ctx.labels[0] ? { kind, labelId: ctx.labels[0].id as never } : null;
    case 'archive':
    case 'markRead':
      return { kind };
    case 'snooze':
      return { kind, forMinutes: 24 * 60 };
    case 'star':
      return { kind, starred: true };
    case 'setReminder':
      return { kind, afterDays: 3, ifNoReply: true };
    case 'notify':
      return { kind };
    case 'runSkill':
      return { kind, skillKey: 'draft_reply', settings: {}, delivery: 'thread' };
    case 'webhook':
      return ctx.endpoints[0]
        ? { kind, endpointId: ctx.endpoints[0].id, includeContent: false }
        : null;
  }
}

interface StepContext {
  labels: readonly LabelChoice[];
  skills: readonly AiSkill[];
  endpoints: readonly WebhookEndpoint[];
}

function StepFields({
  step,
  ctx,
  onChange,
}: {
  step: AutomationStep;
  ctx: StepContext;
  onChange: (step: AutomationStep) => void;
}) {
  switch (step.kind) {
    case 'label':
      return (
        <FieldSelect
          aria-label="Label"
          data-testid="step-label"
          className="w-56"
          value={step.labelId}
          onChange={(event) => onChange({ ...step, labelId: event.target.value as never })}
        >
          {ctx.labels.some((l) => l.id === step.labelId) ? null : (
            <option value={step.labelId}>A label</option>
          )}
          {ctx.labels.map((label) => (
            <option key={label.id} value={label.id}>
              {label.pending ? `${label.name} (will be created)` : label.name}
            </option>
          ))}
        </FieldSelect>
      );
    case 'snooze':
      return step.untilTime !== undefined ? (
        <Input
          type="time"
          aria-label="Until"
          className="w-28"
          value={step.untilTime}
          onChange={(event) => onChange({ kind: 'snooze', untilTime: event.target.value })}
        />
      ) : (
        <label className="flex items-center gap-1 text-ui text-fg">
          for
          <Input
            type="number"
            min={15}
            max={90 * 24 * 60}
            step={15}
            aria-label="Minutes"
            data-testid="step-snooze-minutes"
            className="w-24"
            value={step.forMinutes ?? 60}
            onChange={(event) =>
              // Kept as typed; saving refuses less than 15 minutes (and 0) with a message.
              onChange({ kind: 'snooze', forMinutes: Math.trunc(Number(event.target.value)) || 0 })
            }
          />
          minutes
        </label>
      );
    case 'star':
      return (
        <FieldSelect
          aria-label="Star"
          className="w-40"
          value={step.starred ? 'on' : 'off'}
          onChange={(event) => onChange({ ...step, starred: event.target.value === 'on' })}
        >
          <option value="on">Add the star</option>
          <option value="off">Remove the star</option>
        </FieldSelect>
      );
    case 'setReminder':
      return (
        <label className="flex items-center gap-1 text-ui text-fg">
          in
          <Input
            type="number"
            min={1}
            max={60}
            aria-label="Days"
            className="w-20"
            value={step.afterDays}
            onChange={(event) => onChange({ ...step, afterDays: Number(event.target.value) })}
          />
          days
        </label>
      );
    case 'notify':
      return (
        <Input
          aria-label="Note"
          placeholder="Optional note"
          className="min-w-48 flex-1"
          maxLength={300}
          value={step.text ?? ''}
          onChange={(event) =>
            onChange(
              event.target.value
                ? { kind: 'notify', text: event.target.value }
                : { kind: 'notify' },
            )
          }
        />
      );
    case 'runSkill': {
      // Skills a step can run: on, confirmed, for automations, and not `json` (refused as steps).
      const custom = ctx.skills.filter(
        (skill) =>
          skill.slug &&
          skill.enabled &&
          skill.confirmed &&
          skill.config.output !== 'json' &&
          (skill.config.surfaces ?? []).includes('automation'),
      );
      const known =
        BUILT_IN_STEP_SKILLS.some((s) => s.key === step.skillKey) ||
        custom.some((s) => s.slug === step.skillKey);
      return (
        <>
          <FieldSelect
            aria-label="Skill"
            data-testid="step-skill"
            className="w-56"
            value={step.skillKey}
            onChange={(event) => onChange({ ...step, skillKey: event.target.value, settings: {} })}
          >
            {known ? null : <option value={step.skillKey}>{step.skillKey}</option>}
            {BUILT_IN_STEP_SKILLS.map((s) => (
              <option key={s.key} value={s.key}>
                {s.name}
              </option>
            ))}
            {custom.map((s) => (
              <option key={s.id} value={s.slug!}>
                {s.name} (/{s.slug})
              </option>
            ))}
          </FieldSelect>
          <FieldSelect
            aria-label="Deliver to"
            data-testid="step-delivery"
            className="w-44"
            value={step.delivery}
            onChange={(event) =>
              onChange({ ...step, delivery: event.target.value as typeof step.delivery })
            }
          >
            <option value="thread">The thread</option>
            <option value="notification">A notification</option>
            <option value="briefs">Briefs</option>
          </FieldSelect>
        </>
      );
    }
    case 'webhook': {
      const endpoint = ctx.endpoints.find((e) => e.id === step.endpointId);
      return (
        <div className="flex w-full flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <FieldSelect
              aria-label="Webhook"
              data-testid="step-webhook"
              className="w-56"
              value={step.endpointId}
              onChange={(event) =>
                onChange({ ...step, endpointId: event.target.value as typeof step.endpointId })
              }
            >
              {endpoint ? null : <option value={step.endpointId}>A removed webhook</option>}
              {ctx.endpoints.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                  {e.status === 'ok' ? '' : e.status === 'failing' ? ' (failing)' : ' (off)'}
                </option>
              ))}
            </FieldSelect>
            <label className="flex items-center gap-2 text-ui text-fg">
              <input
                type="checkbox"
                data-testid="step-webhook-content"
                className="size-3.5 cursor-pointer accent-brand"
                checked={step.includeContent}
                onChange={(event) =>
                  onChange({ ...step, includeContent: event.currentTarget.checked })
                }
              />
              Include the mail’s content
            </label>
          </div>
          {step.includeContent ? (
            <InlineNotice data-testid="step-webhook-warning" className="bg-panel">
              {WEBHOOK_CONTENT_WARNING}
            </InlineNotice>
          ) : (
            <p className="text-xs text-fg-tertiary">{WEBHOOK_METADATA_NOTE}</p>
          )}
        </div>
      );
    }
    default:
      return null;
  }
}

export function StepsEditor({
  steps,
  labels,
  skills,
  endpoints,
  onChange,
}: {
  steps: AutomationStep[];
  labels: readonly LabelChoice[];
  skills: readonly AiSkill[];
  endpoints: readonly WebhookEndpoint[];
  onChange: (steps: AutomationStep[]) => void;
}) {
  const webhooksSettings = useSettingsTarget('webhooks');
  const ctx: StepContext = { labels, skills, endpoints };
  const kinds = (Object.keys(STEP_TEXT) as StepKind[]).filter(
    (kind) => defaultStep(kind, ctx) !== null,
  );
  return (
    <div className="flex flex-col gap-2" data-testid="automation-steps">
      {steps.map((step, index) => (
        <div
          key={index}
          data-testid="automation-step"
          data-kind={step.kind}
          className="flex items-start gap-2 rounded-md bg-hover p-2"
        >
          <span className="w-4 pt-2 text-end text-xs text-fg-tertiary tabular-nums">
            {index + 1}
          </span>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <FieldSelect
              aria-label="Step"
              data-testid="step-kind"
              className="w-48"
              value={step.kind}
              onChange={(event) => {
                const next = defaultStep(event.target.value as StepKind, ctx);
                if (next) onChange(steps.map((s, i) => (i === index ? next : s)));
              }}
            >
              {(kinds.includes(step.kind) ? kinds : [step.kind, ...kinds]).map((kind) => (
                <option key={kind} value={kind}>
                  {STEP_TEXT[kind]}
                </option>
              ))}
            </FieldSelect>
            <StepFields
              step={step}
              ctx={ctx}
              onChange={(next) => onChange(steps.map((s, i) => (i === index ? next : s)))}
            />
          </div>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label="Remove step"
            disabled={steps.length <= 1}
            onClick={() => onChange(steps.filter((_, i) => i !== index))}
          >
            <IconX aria-hidden />
          </Button>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="-ms-2"
          data-testid="step-add"
          disabled={steps.length >= MAX_AUTOMATION_STEPS}
          onClick={() => onChange([...steps, { kind: 'archive' }])}
        >
          <IconPlus aria-hidden />
          Add step
        </Button>
        {endpoints.length === 0 ? (
          <span className="text-xs text-fg-tertiary">
            To send to a webhook, add one first.{' '}
            <Link
              {...asLink(webhooksSettings)}
              className={buttonVariants({ size: 'xs', variant: 'link' })}
            >
              Manage webhooks
            </Link>
          </span>
        ) : null}
      </div>
    </div>
  );
}
