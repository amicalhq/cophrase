// SPDX-License-Identifier: AGPL-3.0-only

// Settings > Semantic search: an opt-in that names the provider mail text goes to, the model
// (only models that produce 768 dimensions work; Anthropic has none), an index estimate the user
// confirms before the bulk index, pause, and turning it off (which deletes the embeddings).
import {
  AI_COMMANDS,
  IndexEmbeddingsResult,
  PROVIDER_CHOSEN_MODEL,
  type AiProvider,
  type AiSettings,
  type EmbeddingIndexEstimate,
  type EmbeddingModel,
} from '@cophrase/contracts';
import { Badge, Button, InlineNotice, Input, Notice, SkeletonRows, toast } from '@cophrase/ui';
import {
  EditorActions,
  EditorForm,
  FieldSelect,
  Properties,
  PropertyRow,
  SaveButton,
  Section,
} from '../parts.tsx';
import { IconSearch } from '@tabler/icons-react';
import { useId, useState } from 'react';
import { useCapabilities } from '../../data.ts';
import { ConfirmRemoveButton } from '../../routes/settings/signatures-ui.tsx';
import { describeAiError, runAiCommand } from './api.ts';
import { useAiSettings, useProviders } from './data.ts';
import { useEmbeddingModel } from './memory-webhook-data.ts';
import {
  canEmbed,
  EMBEDDING_STATE_TEXT,
  embeddingChoices,
  tokensText,
} from './memory-webhook-logic.ts';
import { providerTypeLabel } from './providers-card.tsx';

const failed = (title: string) => (error: unknown) =>
  toast.error(title, { description: describeAiError(error) });

function SetupForm({
  settings,
  providers,
  model,
}: {
  settings: AiSettings;
  providers: AiProvider[];
  model: EmbeddingModel | undefined;
}) {
  const ids = useId();
  const { patch } = useAiSettings();
  const usable = providers.filter((provider) => canEmbed(provider.providerType));
  const [providerId, setProviderId] = useState(model?.providerId ?? usable[0]?.id ?? '');
  const provider = usable.find((candidate) => candidate.id === providerId);
  const [name, setName] = useState(model?.model ?? '');
  const [daysText, setDaysText] = useState(String(model?.windowDays ?? 365));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const choices = provider ? embeddingChoices(provider.providerType) : [];
  // A provider that picks its own embedding model saves a marker in place of a name.
  const chosen = provider?.picksOwnModel === true;
  // The agreement names a provider: it is asked again for another provider than the model's.
  const needsAgreement =
    settings.semanticSearch.acknowledgedAt === null || model?.providerId !== providerId;
  const parsedDays = Math.round(Number(daysText));
  const ready =
    provider !== undefined && (chosen || name.trim() !== '') && Number.isFinite(parsedDays);

  const submit = async () => {
    if (!provider || !ready) return;
    const windowDays = Math.min(3650, Math.max(1, parsedDays));
    setDaysText(String(windowDays));
    setBusy(true);
    setError(null);
    try {
      if (needsAgreement) {
        await patch({ semanticSearch: { acknowledgedAt: new Date().toISOString() } });
      }
      await runAiCommand(AI_COMMANDS.configureEmbedding, {
        providerId: provider.id,
        model: chosen ? PROVIDER_CHOSEN_MODEL : name.trim(),
        windowDays,
      });
      toast.success('Semantic search is on');
    } catch (failure) {
      setError(describeAiError(failure));
    } finally {
      setBusy(false);
    }
  };

  const anthropicOnly = providers.length > 0 && usable.length === 0;
  return (
    <EditorForm
      data-testid="semantic-form"
      className="gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {providers.length === 0 ? (
        <p className="text-ui text-fg-tertiary" data-testid="semantic-no-provider">
          Add a provider in AI settings first.
        </p>
      ) : anthropicOnly ? (
        <p className="text-ui text-fg-tertiary" data-testid="semantic-anthropic-only">
          Anthropic doesn’t offer embedding models. Add an OpenAI or OpenAI-compatible provider
          (OpenRouter, a local Ollama) to use semantic search.
        </p>
      ) : (
        <>
          <Properties>
            <PropertyRow
              label="Provider"
              htmlFor={`${ids}-provider`}
              hint={
                providers.length > usable.length
                  ? 'Anthropic isn’t listed: it has no embedding models.'
                  : undefined
              }
            >
              <FieldSelect
                id={`${ids}-provider`}
                data-testid="semantic-provider"
                className="sm:w-72"
                value={providerId}
                onChange={(event) => {
                  setProviderId(event.target.value);
                  setName('');
                }}
              >
                {usable.map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>
                    {candidate.displayName}
                  </option>
                ))}
              </FieldSelect>
            </PropertyRow>
            {chosen ? (
              <PropertyRow label="Model">
                <span className="text-ui text-fg-secondary" data-testid="semantic-model-chosen">
                  Chosen by {provider?.displayName}
                </span>
              </PropertyRow>
            ) : (
              <PropertyRow
                label="Model"
                htmlFor={`${ids}-model`}
                align="start"
                hint="The server checks it with one small test call before it accepts it."
              >
                <ul className="flex flex-col gap-1" data-testid="semantic-models">
                  {choices.map((choice) => (
                    <li key={choice.model} data-testid={`semantic-hint-${choice.model}`}>
                      <button
                        type="button"
                        disabled={!choice.fits}
                        aria-pressed={name === choice.model}
                        onClick={() => setName(choice.model)}
                        className="flex w-full items-center gap-3 rounded-md border border-border px-3 py-2 text-start outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 aria-pressed:border-ring aria-pressed:bg-selected"
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block font-mono text-xs text-fg">{choice.model}</span>
                          <span className="block text-xs text-fg-tertiary">{choice.note}</span>
                        </span>
                        <span className="text-xs text-fg-secondary">
                          {name === choice.model ? 'Selected' : 'Use'}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
                <Input
                  id={`${ids}-model`}
                  data-testid="semantic-model"
                  value={name}
                  maxLength={200}
                  placeholder="Or another model that makes 768 dimensions"
                  onChange={(event) => setName(event.target.value)}
                />
              </PropertyRow>
            )}
            <PropertyRow label="Index the last" htmlFor={`${ids}-days`}>
              <div className="flex items-center gap-2 text-ui text-fg-tertiary">
                <Input
                  id={`${ids}-days`}
                  data-testid="semantic-window"
                  type="number"
                  min={1}
                  max={3650}
                  className="w-24"
                  value={daysText}
                  onChange={(event) => setDaysText(event.target.value)}
                  onBlur={() => {
                    const days = Math.round(Number(daysText));
                    setDaysText(
                      String(Number.isFinite(days) ? Math.min(3650, Math.max(1, days)) : 365),
                    );
                  }}
                />
                days of mail
              </div>
            </PropertyRow>
          </Properties>
          <InlineNotice data-testid="semantic-consent" icon={<IconSearch aria-hidden />}>
            {needsAgreement ? 'By turning this on you agree: ' : 'You agreed: '}
            the text of your mail (sender, subject and body, in short pieces) is sent to{' '}
            <strong>{provider?.displayName ?? 'your provider'}</strong>
            {provider && !chosen ? ` (${providerTypeLabel(provider)})` : ''} to turn it into
            embeddings. Once on, new mail is sent to it as it arrives (plus one small test call
            now); your existing mail is sent only after you confirm an estimate. The embeddings are
            kept on this server and deleted when you turn this off.
          </InlineNotice>
          {error ? (
            <p role="alert" data-testid="semantic-error" className="text-ui text-destructive">
              {error}
            </p>
          ) : null}
          <EditorActions>
            <SaveButton disabled={busy || !ready} data-testid="semantic-enable">
              {needsAgreement ? 'Agree and turn on' : 'Turn on semantic search'}
            </SaveButton>
          </EditorActions>
        </>
      )}
    </EditorForm>
  );
}

function EstimateBox({
  provider,
  estimate,
  busy,
  onConfirm,
  onCancel,
}: {
  provider: string;
  estimate: EmbeddingIndexEstimate;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div data-testid="semantic-estimate" className="flex flex-col gap-2 rounded-md bg-hover p-3">
      <p className="text-ui text-fg">
        About{' '}
        <strong data-testid="estimate-messages">{estimate.messages.toLocaleString('en-US')}</strong>{' '}
        messages ({estimate.chunks.toLocaleString('en-US')} pieces, roughly{' '}
        <span data-testid="estimate-tokens">{tokensText(estimate.estimatedTokens)}</span> tokens)
        will be sent to {provider}. Your provider bills this to your key.
      </p>
      <div className="flex gap-2">
        <Button size="sm" data-testid="semantic-index-confirm" disabled={busy} onClick={onConfirm}>
          Index {estimate.messages.toLocaleString('en-US')} messages
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function ModelStatus({
  model,
  provider,
}: {
  model: EmbeddingModel;
  provider: AiProvider | undefined;
}) {
  const [estimate, setEstimate] = useState<EmbeddingIndexEstimate | null>(null);
  const [busy, setBusy] = useState(false);
  const providerName = provider?.displayName ?? 'your provider';

  const run = async (action: () => Promise<unknown>, title: string) => {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      failed(title)(error);
    } finally {
      setBusy(false);
    }
  };

  const estimateIndex = () =>
    run(async () => {
      const result = IndexEmbeddingsResult.parse(
        await runAiCommand(AI_COMMANDS.indexEmbeddings, { estimateOnly: true }),
      );
      if (result.status === 'estimate') setEstimate(result.estimate);
    }, 'Couldn’t estimate the index');

  return (
    <div className="flex flex-col gap-3" data-testid="semantic-status">
      <div className="flex flex-wrap items-center gap-2 text-ui text-fg">
        <Badge variant="outline" data-testid="semantic-state" data-state={model.state}>
          {EMBEDDING_STATE_TEXT[model.state]}
        </Badge>
        <span data-testid="semantic-current">
          {provider?.picksOwnModel
            ? `${providerName} · last ${model.windowDays} days`
            : `${model.model} · ${providerName} · last ${model.windowDays} days`}
        </span>
      </div>
      <p className="text-ui text-fg-tertiary">
        {model.state === 'indexing'
          ? 'Your existing mail is being indexed in the background. Search keeps working meanwhile, over what is done.'
          : model.state === 'paused'
            ? 'Indexing is paused. New mail isn’t indexed until you resume.'
            : 'New mail is indexed as it arrives. Index your existing mail to search it by meaning too.'}
      </p>
      {estimate ? (
        <EstimateBox
          provider={providerName}
          estimate={estimate}
          busy={busy}
          onCancel={() => setEstimate(null)}
          onConfirm={() =>
            void run(async () => {
              await runAiCommand(AI_COMMANDS.indexEmbeddings, {});
              setEstimate(null);
              toast.success('Indexing started');
            }, 'Couldn’t start indexing')
          }
        />
      ) : null}
      <div className="flex flex-wrap gap-2">
        {model.state === 'ready' || model.state === 'paused' ? (
          <Button
            size="sm"
            variant="outline"
            data-testid="semantic-index"
            disabled={busy || estimate !== null}
            onClick={() => void estimateIndex()}
          >
            Index my existing mail
          </Button>
        ) : null}
        {model.state === 'paused' && model.providerId ? (
          <Button
            size="sm"
            variant="outline"
            data-testid="semantic-resume"
            disabled={busy}
            onClick={() =>
              void run(
                () =>
                  runAiCommand(AI_COMMANDS.configureEmbedding, {
                    providerId: model.providerId,
                    model: model.model,
                    windowDays: model.windowDays,
                  }),
                'Couldn’t resume',
              )
            }
          >
            Resume
          </Button>
        ) : null}
        {model.state === 'indexing' || model.state === 'ready' ? (
          <Button
            size="sm"
            variant="outline"
            data-testid="semantic-pause"
            disabled={busy}
            onClick={() =>
              void run(() => runAiCommand(AI_COMMANDS.pauseEmbedding, {}), 'Couldn’t pause')
            }
          >
            Pause
          </Button>
        ) : null}
        <ConfirmRemoveButton
          label="Turn off"
          ariaLabel="Turn off semantic search"
          title="Turn off semantic search?"
          description="Your embeddings are deleted from this server. Search goes back to matching words. Turning it on again indexes your mail again."
          confirmLabel="Turn off and delete embeddings"
          onConfirm={() =>
            runAiCommand(AI_COMMANDS.disableEmbedding, {}).catch((error: unknown) => {
              failed('Couldn’t turn it off')(error);
              throw error;
            })
          }
        />
      </div>
    </div>
  );
}

export function SemanticSearchCard() {
  const capabilities = useCapabilities();
  const { value: settings, ready: settingsReady } = useAiSettings();
  const { providers: usable, ready: providersReady } = useProviders();
  // Semantic search embeds with the user's own providers only.
  const providers = usable.filter((provider) => provider.ownerType === 'user');
  const { model, ready: modelReady } = useEmbeddingModel();
  const supported = capabilities.data?.capabilities.ai?.semanticSearch === true;

  if (!capabilities.data || !settingsReady || !providersReady || !modelReady)
    return <SkeletonRows count={3} />;
  if (!supported) {
    return (
      <Notice
        data-testid="semantic-unavailable"
        icon={<IconSearch stroke={1.5} />}
        title="Semantic search isn’t available here"
      >
        This server can’t make embeddings.
      </Notice>
    );
  }
  const active = model !== undefined && model.state !== 'off';
  return (
    <Section
      title="Semantic search"
      description={
        <>
          Find mail by meaning, not just words. Search and Ask AI use it together with keyword
          search. It is off until you turn it on.
        </>
      }
      data-testid="semantic-search"
      contentClassName="gap-3"
    >
      {active ? (
        <ModelStatus
          model={model}
          provider={providers.find((candidate) => candidate.id === model.providerId)}
        />
      ) : (
        <SetupForm
          key={model?.id ?? 'none'}
          settings={settings}
          providers={providers}
          model={model}
        />
      )}
    </Section>
  );
}
