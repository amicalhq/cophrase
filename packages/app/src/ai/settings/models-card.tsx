// SPDX-License-Identifier: AGPL-3.0-only

// AI settings: which model answers each tier, the approval policy per effect, the user
// instruction, and the one-time data-sharing acknowledgement (which names the provider).
import {
  MODEL_TIERS,
  PROVIDER_CHOSEN_MODEL,
  TOOL_EFFECTS,
  type AiProvider,
  type AiSettings,
  type ApprovalMode,
  type ModelRef,
  type ModelTier,
  type ToolEffect,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import {
  Badge,
  Button,
  Input,
  Separator,
  SettingsField as Field,
  Textarea,
  ToggleGroup,
  ToggleGroupItem,
  toast,
} from '@cophrase/ui';
import { FieldSelect, Section } from '../parts.tsx';
import { useId, useState } from 'react';
import { describeAiError } from './api.ts';
import { needsNewAgreement } from './agreement.ts';
import { useProviders } from './data.ts';

const failed = (error: unknown) =>
  toast.error('Couldn’t save', { description: describeAiError(error) });

const TIER_TEXT: Record<ModelTier, { label: string; description: string }> = {
  classify: {
    label: 'Classify',
    description:
      'For fast, cheap classification models. Labels use it; when it isn’t set, Fast is used.',
  },
  fast: {
    label: 'Fast',
    description: 'Quick, low-cost work such as summaries. AI is off until this is set.',
  },
  standard: {
    label: 'Standard',
    description: 'Drafts and rewrites. When it isn’t set, Fast is used.',
  },
  strong: {
    label: 'Strong',
    description: 'Harder questions. Falls back to Standard, then Fast.',
  },
};

type Draft = Record<ModelTier, { providerId: string; model: string }>;

function toDraft(settings: AiSettings): Draft {
  return Object.fromEntries(
    MODEL_TIERS.map((tier) => [
      tier,
      {
        providerId: settings.tiers[tier]?.providerId ?? '',
        model: settings.tiers[tier]?.model ?? '',
      },
    ]),
  ) as Draft;
}

function sameDraft(a: Draft, b: Draft): boolean {
  return MODEL_TIERS.every(
    (tier) => a[tier].providerId === b[tier].providerId && a[tier].model === b[tier].model,
  );
}

export function ModelsCard({
  settings,
  save,
}: {
  settings: AiSettings;
  save: (patch: Partial<AiSettings>) => Promise<void>;
}) {
  const ids = useId();
  const { providers } = useProviders();
  const saved = toDraft(settings);
  const [draft, setDraft] = useState<Draft>(saved);
  const [busy, setBusy] = useState(false);
  /** The provider of `providerId` when it picks its own model, else undefined. */
  const choosesModel = (providerId: string) =>
    providers.find((p: AiProvider) => p.id === providerId && p.picksOwnModel);
  const half = MODEL_TIERS.filter(
    (tier) => (draft[tier].providerId === '') !== (draft[tier].model.trim() === ''),
  );
  const valid = half.length === 0;
  const dirty = !sameDraft(draft, saved);

  const submit = async () => {
    if (!valid) return;
    setBusy(true);
    try {
      const tiers = Object.fromEntries(
        MODEL_TIERS.map((tier) => [
          tier,
          draft[tier].providerId
            ? ({
                providerId: draft[tier].providerId as Id<'aip'>,
                model: draft[tier].model.trim(),
              } satisfies ModelRef)
            : null,
        ]),
      ) as AiSettings['tiers'];
      // A provider the agreement didn't name needs its own agreement.
      const again =
        settings.dataSharingAcknowledgedAt !== null && needsNewAgreement(settings.tiers, tiers);
      await save({ tiers, ...(again ? { dataSharingAcknowledgedAt: null } : {}) });
      toast.success(again ? 'Models saved. Agree again to use the new provider.' : 'Models saved');
    } catch (error) {
      failed(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      title="Models"
      description={<>Pick a provider and a model name for each tier. Only Fast is required.</>}
    >
      {MODEL_TIERS.map((tier, index) => (
        <div key={tier}>
          {index > 0 ? <Separator /> : null}
          <Field
            label={TIER_TEXT[tier].label}
            description={TIER_TEXT[tier].description}
            htmlFor={`${ids}-${tier}-provider`}
          >
            <div className="flex flex-wrap items-center gap-2">
              <FieldSelect
                id={`${ids}-${tier}-provider`}
                data-testid={`tier-${tier}-provider`}
                className="w-44"
                aria-label={`${TIER_TEXT[tier].label} provider`}
                value={draft[tier].providerId}
                onChange={(event) => {
                  const providerId = event.target.value;
                  // A provider that picks its own model per tier saves a marker in its place.
                  setDraft({
                    ...draft,
                    [tier]: {
                      providerId,
                      model: choosesModel(providerId)
                        ? PROVIDER_CHOSEN_MODEL
                        : choosesModel(draft[tier].providerId)
                          ? ''
                          : draft[tier].model,
                    },
                  });
                }}
              >
                <option value="">{tier === 'fast' ? 'Not set' : 'Use fallback'}</option>
                {providers.map((provider: AiProvider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.ownerType === 'organization'
                      ? `${provider.displayName} (workspace)`
                      : provider.displayName}
                  </option>
                ))}
              </FieldSelect>
              {choosesModel(draft[tier].providerId) ? (
                <span
                  data-testid={`tier-${tier}-model-chosen`}
                  className="w-44 text-ui text-fg-secondary"
                >
                  Chosen by {choosesModel(draft[tier].providerId)?.displayName}
                </span>
              ) : (
                <Input
                  data-testid={`tier-${tier}-model`}
                  aria-label={`${TIER_TEXT[tier].label} model`}
                  className="w-44"
                  placeholder="Model name"
                  value={draft[tier].model}
                  onChange={(event) =>
                    setDraft({ ...draft, [tier]: { ...draft[tier], model: event.target.value } })
                  }
                />
              )}
            </div>
          </Field>
        </div>
      ))}
      {!valid ? (
        <p role="alert" data-testid="tiers-incomplete" className="pb-2 text-sm text-destructive">
          Choose both a provider and a model name for{' '}
          {half.map((tier) => TIER_TEXT[tier].label).join(', ')}, or clear both.
        </p>
      ) : null}
      <div>
        <Button
          size="sm"
          data-testid="tiers-save"
          disabled={busy || !valid || !dirty}
          onClick={() => void submit()}
        >
          Save models
        </Button>
      </div>
    </Section>
  );
}

const EFFECT_TEXT: Record<Exclude<ToolEffect, 'send'>, { label: string; description: string }> = {
  read: { label: 'Read mail', description: 'Search and read your mail and calendar.' },
  additive: {
    label: 'Add',
    description: 'Create drafts and reminders. Nothing leaves your mailbox.',
  },
  write: {
    label: 'Change',
    description: 'Label, archive, snooze or otherwise change your mail and calendar.',
  },
  external: { label: 'Outside actions', description: 'Anything that reaches beyond your mail.' },
};

export function PolicyCard({
  settings,
  save,
}: {
  settings: AiSettings;
  save: (patch: Partial<AiSettings>) => Promise<void>;
}) {
  const policy = settings.approvalPolicy;
  return (
    <Section
      title="Approvals"
      description={
        <>
          What AI may do on its own when it picks a step itself. Even when set to Allow, changes to
          other conversations and bulk changes still ask once AI has read outside mail.
        </>
      }
    >
      {TOOL_EFFECTS.filter((effect) => effect !== 'send').map((effect, index) => {
        const key = effect;
        return (
          <div key={effect}>
            {index > 0 ? <Separator /> : null}
            <Field label={EFFECT_TEXT[key].label} description={EFFECT_TEXT[key].description}>
              <ToggleGroup
                aria-label={`${EFFECT_TEXT[key].label} approval`}
                data-testid={`policy-${effect}`}
                variant="outline"
                size="sm"
                spacing={0}
                value={[policy[key]]}
                onValueChange={(value: string[]) => {
                  const next = value[0];
                  if (next === 'auto' || next === 'ask')
                    void save({
                      approvalPolicy: { ...policy, [key]: next satisfies ApprovalMode },
                    }).catch(failed);
                }}
              >
                <ToggleGroupItem value="auto" className="px-2.5">
                  Allow
                </ToggleGroupItem>
                <ToggleGroupItem value="ask" className="px-2.5">
                  Ask me
                </ToggleGroupItem>
              </ToggleGroup>
            </Field>
          </div>
        );
      })}
      <Separator />
      <Field label="Send" description="AI never sends mail without your approval of that message.">
        <Badge variant="outline" data-testid="policy-send">
          Always ask
        </Badge>
      </Field>
    </Section>
  );
}

export function InstructionCard({
  settings,
  save,
}: {
  settings: AiSettings;
  save: (patch: Partial<AiSettings>) => Promise<void>;
}) {
  const ids = useId();
  const stored = settings.instruction ?? '';
  const [text, setText] = useState(stored);
  const [busy, setBusy] = useState(false);
  const dirty = text.trim() !== stored;
  return (
    <Section
      title="Your instruction"
      description={<>Added to everything AI writes for you: tone, language, how you sign off.</>}
      contentClassName="gap-3"
    >
      <label htmlFor={`${ids}-instruction`} className="sr-only">
        Instruction
      </label>
      <Textarea
        id={`${ids}-instruction`}
        data-testid="ai-instruction"
        rows={4}
        maxLength={2000}
        value={text}
        placeholder="Write short, friendly replies. Answer in the language of the mail."
        onChange={(event) => setText(event.target.value)}
      />
      <div>
        <Button
          size="sm"
          data-testid="ai-instruction-save"
          disabled={busy || !dirty}
          onClick={() => {
            setBusy(true);
            save({ instruction: text.trim() === '' ? null : text.trim() })
              .then(() => toast.success('Instruction saved'))
              .catch(failed)
              .finally(() => setBusy(false));
          }}
        >
          Save instruction
        </Button>
      </div>
    </Section>
  );
}

/** The provider names a data-sharing notice names: those the tiers use, else every provider. */
export function sharedWith(settings: AiSettings, providers: readonly AiProvider[]): string[] {
  const used = new Set<string>();
  for (const tier of MODEL_TIERS) {
    const ref = settings.tiers[tier];
    if (ref) used.add(ref.providerId);
  }
  const chosen = providers.filter((p) => used.has(p.id));
  return (chosen.length > 0 ? chosen : providers).map((p) => p.displayName);
}

export function DataSharingCard({
  settings,
  save,
}: {
  settings: AiSettings;
  save: (patch: Partial<AiSettings>) => Promise<void>;
}) {
  const { providers } = useProviders();
  const names = sharedWith(settings, providers);
  const acknowledged = settings.dataSharingAcknowledgedAt;
  return (
    <Section
      title="What AI sees"
      description={
        <>
          {acknowledged
            ? `You agreed on ${new Date(acknowledged).toLocaleDateString()}. AI sends the mail it works on to ${names.join(', ') || 'your provider'}.`
            : names.length > 0
              ? `To work on your mail, AI sends it (sender, subject, text and the labels you set up) to ${names.join(', ')}. Nothing is sent until you agree, and you can turn it off here any time.${settings.tiers.fast === null ? ' Choose a model for Fast first.' : ''}`
              : 'Add a provider first. AI sends the mail it works on to the provider you choose, and only after you agree.'}
        </>
      }
      data-testid="data-sharing"
    >
      {acknowledged ? (
        <Button
          size="sm"
          variant="outline"
          data-testid="ai-withdraw"
          onClick={() => void save({ dataSharingAcknowledgedAt: null }).catch(failed)}
        >
          Turn AI off
        </Button>
      ) : (
        <Button
          size="sm"
          data-testid="ai-acknowledge"
          disabled={names.length === 0 || settings.tiers.fast === null}
          onClick={() =>
            void save({ dataSharingAcknowledgedAt: new Date().toISOString() }).catch(failed)
          }
        >
          Agree and turn on AI
        </Button>
      )}
    </Section>
  );
}
