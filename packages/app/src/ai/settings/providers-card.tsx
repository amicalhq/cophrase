// SPDX-License-Identifier: AGPL-3.0-only

// AI settings: providers (add, test, remove). The key goes to the server in the create command and
// is never shown again; a row only says whether a key is stored.
import {
  AI_COMMANDS,
  PROVIDER_TYPES,
  type AiProvider,
  type AiSettings,
  type ProviderTestResult,
  type ProviderType,
} from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { Badge, Button, Input, SkeletonRows, toast } from '@cophrase/ui';
import {
  EditorActions,
  EditorForm,
  EmptyLine,
  FieldSelect,
  Properties,
  PropertyRow,
  Row,
  RowDelete,
  Rows,
  SaveButton,
  Section,
} from '../parts.tsx';
import { IconPlus, IconSparkles } from '@tabler/icons-react';
import { useId, useState } from 'react';
import { describeAiError, runAiCommand, testProvider } from './api.ts';
import { useProviders } from './data.ts';

/** The name of each provider type people can add. */
export const PROVIDER_LABELS: Record<ProviderType, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  openai_compatible: 'OpenAI-compatible (OpenRouter, Ollama, …)',
};

/**
 * A provider's type as shown: the built-in name of its type, or for a type this app has no name
 * for (a provider a server module adds) the provider's own display name.
 */
export function providerTypeLabel(provider: Pick<AiProvider, 'providerType' | 'displayName'>) {
  return Object.hasOwn(PROVIDER_LABELS, provider.providerType)
    ? PROVIDER_LABELS[provider.providerType as ProviderType]
    : provider.displayName;
}

const STATUS_TEXT: Record<AiProvider['status'], string> = {
  ok: 'Working',
  auth_failed: 'Key not accepted',
  unreachable: 'Can’t be reached',
};

/** The first model a tier maps to this provider (the test's default model). */
export function modelFor(settings: AiSettings, providerId: string): string {
  for (const tier of ['fast', 'standard', 'strong', 'classify'] as const) {
    const ref = settings.tiers[tier];
    if (ref?.providerId === providerId) return ref.model;
  }
  return '';
}

function testText(result: ProviderTestResult): string {
  if (result.status === 'ok')
    return result.latencyMs === null ? 'Working' : `Working (${result.latencyMs} ms)`;
  if (result.status === 'auth_failed') return 'The provider didn’t accept the key.';
  if (result.status === 'failed')
    return 'The provider refused the test call. Check the model name.';
  return 'The provider can’t be reached.';
}

export function ProviderRow({
  provider,
  settings,
  canRemove = true,
}: {
  provider: AiProvider;
  settings: AiSettings;
  /** Whether the row offers Remove (default true). */
  canRemove?: boolean;
}) {
  const ids = useId();
  // The model to test with follows the tier mapping until the user types another.
  const [typed, setTyped] = useState<string | null>(null);
  const model = typed ?? modelFor(settings, provider.id);
  const setModel = setTyped;
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<ProviderTestResult | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const test = async () => {
    setTesting(true);
    setFailure(null);
    try {
      setResult(await testProvider(provider.id, model.trim()));
    } catch (error) {
      setResult(null);
      setFailure(describeAiError(error));
    } finally {
      setTesting(false);
    }
  };
  return (
    <Row
      data-testid="provider-row"
      data-provider={provider.id}
      title={<span data-testid="provider-name">{provider.displayName}</span>}
      badges={
        <Badge
          variant={provider.status === 'ok' ? 'secondary' : 'destructive'}
          data-testid="provider-status"
        >
          {STATUS_TEXT[provider.status]}
        </Badge>
      }
      meta={`${providerTypeLabel(provider)}${provider.baseUrl ? ` · ${provider.baseUrl}` : ''}${provider.hasKey ? ' · key stored' : ' · no key'}`}
      actions={
        canRemove ? (
          <RowDelete
            ariaLabel={`Remove ${provider.displayName}`}
            title={`Remove “${provider.displayName}”?`}
            description="Its key is deleted. Models that use it stop working until you pick another provider."
            confirmLabel="Remove provider"
            onConfirm={() =>
              runAiCommand(AI_COMMANDS.deleteProvider, { id: provider.id }).catch(
                (error: unknown) => {
                  toast.error('Couldn’t remove the provider', {
                    description: describeAiError(error),
                  });
                  throw error;
                },
              )
            }
          />
        ) : undefined
      }
      trailing={
        <form
          className="hidden items-center gap-1 sm:flex"
          onSubmit={(event) => {
            event.preventDefault();
            if (model.trim() !== '') void test();
          }}
        >
          <label htmlFor={`${ids}-model`} className="sr-only">
            Model to test
          </label>
          <Input
            id={`${ids}-model`}
            data-testid="provider-test-model"
            className="h-7 w-36"
            value={model}
            placeholder="Model name"
            onChange={(event) => setModel(event.target.value)}
          />
          <Button
            type="submit"
            size="sm"
            variant="ghost"
            data-testid="provider-test"
            disabled={testing || model.trim() === ''}
          >
            {testing ? 'Testing…' : 'Test'}
          </Button>
        </form>
      }
    >
      {result ? (
        <span
          role="status"
          data-testid="provider-test-result"
          data-status={result.status}
          className="text-xs text-fg-secondary"
        >
          {testText(result)}
        </span>
      ) : null}
      {failure ? (
        <span role="alert" className="text-xs text-destructive">
          {failure}
        </span>
      ) : null}
    </Row>
  );
}

export function AddProviderForm({
  onDone,
  command = AI_COMMANDS.createProvider,
}: {
  onDone: () => void;
  /** The command that creates the provider (default `ai.provider.create`). */
  command?: string;
}) {
  const ids = useId();
  const [type, setType] = useState<ProviderType>('openai');
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const compatible = type === 'openai_compatible';
  const valid = name.trim() !== '' && (!compatible || baseUrl.trim() !== '');

  const save = async () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      await runAiCommand(command, {
        id: newId('aip'),
        providerType: type,
        displayName: name.trim(),
        ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
        ...(apiKey ? { apiKey } : {}),
      });
      onDone();
    } catch (failure) {
      setError(describeAiError(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <EditorForm
      data-testid="provider-form"
      className="gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <Properties>
        <PropertyRow label="Provider" htmlFor={`${ids}-type`}>
          <FieldSelect
            className="sm:w-72"
            id={`${ids}-type`}
            data-testid="provider-type"
            value={type}
            onChange={(event) => setType(event.target.value as ProviderType)}
          >
            {PROVIDER_TYPES.map((value) => (
              <option key={value} value={value}>
                {PROVIDER_LABELS[value]}
              </option>
            ))}
          </FieldSelect>
        </PropertyRow>
        <PropertyRow label="Name" htmlFor={`${ids}-name`}>
          <Input
            id={`${ids}-name`}
            data-testid="provider-display-name"
            value={name}
            maxLength={120}
            placeholder="My OpenAI key"
            onChange={(event) => setName(event.target.value)}
            autoFocus
          />
        </PropertyRow>
        {compatible ? (
          <PropertyRow label="Base URL" htmlFor={`${ids}-url`}>
            <Input
              id={`${ids}-url`}
              data-testid="provider-base-url"
              type="url"
              value={baseUrl}
              placeholder="https://openrouter.ai/api/v1"
              onChange={(event) => setBaseUrl(event.target.value)}
            />
          </PropertyRow>
        ) : null}
        <PropertyRow
          label="API key"
          htmlFor={`${ids}-key`}
          hint={`${compatible ? 'Optional for a local server. ' : ''}Stored encrypted on the server and never shown again.`}
        >
          <Input
            id={`${ids}-key`}
            data-testid="provider-api-key"
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
          />
        </PropertyRow>
      </Properties>
      {error ? (
        <p role="alert" data-testid="provider-error" className="text-ui text-destructive">
          {error}
        </p>
      ) : null}
      <EditorActions>
        <SaveButton disabled={busy || !valid} data-testid="provider-save">
          Add provider
        </SaveButton>
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </EditorActions>
    </EditorForm>
  );
}

export function ProvidersCard({ settings }: { settings: AiSettings }) {
  const { providers: all, ready } = useProviders();
  // The caller's own providers; rows owned otherwise show where their owner is managed.
  const providers = all.filter((provider) => provider.ownerType === 'user');
  const [adding, setAdding] = useState(false);
  return (
    <Section
      title="Providers"
      description="Bring your own AI: a key from OpenAI or Anthropic, or any OpenAI-compatible endpoint such as OpenRouter or a local Ollama."
      action={
        <Button
          size="sm"
          variant={providers.length === 0 ? 'default' : 'outline'}
          data-testid="provider-add"
          disabled={adding}
          onClick={() => setAdding(true)}
        >
          <IconPlus stroke={1.75} />
          Add provider
        </Button>
      }
    >
      {adding ? (
        <div className="-mx-2 mb-2 rounded-md bg-hover/60 p-2">
          <AddProviderForm onDone={() => setAdding(false)} />
        </div>
      ) : null}
      {!ready ? (
        <SkeletonRows count={2} />
      ) : providers.length === 0 ? (
        adding ? null : (
          <EmptyLine
            data-testid="providers-empty"
            icon={<IconSparkles stroke={1.5} />}
            title="No providers yet"
            action={
              <Button
                size="sm"
                variant="outline"
                data-testid="provider-add-empty"
                onClick={() => setAdding(true)}
              >
                <IconPlus aria-hidden />
                Add provider
              </Button>
            }
          >
            Add one to use AI.
          </EmptyLine>
        )
      ) : (
        <Rows>
          {providers.map((provider) => (
            <ProviderRow key={provider.id} provider={provider} settings={settings} />
          ))}
        </Rows>
      )}
    </Section>
  );
}
