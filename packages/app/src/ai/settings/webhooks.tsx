// SPDX-License-Identifier: AGPL-3.0-only

// Settings > Webhooks: the endpoints an automation's webhook step can deliver to. The signing
// secret is shown once (when an endpoint is created or its secret rotated); an endpoint that
// failed or was turned off can be turned back on; "Send test" makes one signed sample delivery.
import {
  AI_COMMANDS,
  WebhookSecretResult,
  type WebhookEndpoint,
  type WebhookTestResult,
} from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { Badge, Button, InlineNotice, Input, SkeletonRows, toast } from '@cophrase/ui';
import {
  IconAlertTriangle,
  IconCopy,
  IconKey,
  IconPlayerPause,
  IconPlus,
  IconSend,
  IconShieldLock,
  IconWebhook,
} from '@tabler/icons-react';
import { useId, useState } from 'react';
import {
  CheckLabel,
  EditorActions,
  EditorForm,
  EmptyLine,
  Properties,
  PropertyRow,
  Row,
  RowConfirm,
  RowDelete,
  Rows,
  SaveButton,
  Section,
  TitleInput,
} from '../parts.tsx';
import { useCapabilities } from '../../data.ts';
import { describeAiError, runAiCommand, testWebhook } from './api.ts';
import { useWebhooks } from './memory-webhook-data.ts';
import { WebhookEventsSection } from './webhook-subscriptions.tsx';
import {
  signingSecretOf,
  webhookCodeText,
  webhookStatusText,
  webhookTestText,
  webhookWarnings,
} from './memory-webhook-logic.ts';

/** What the one-time secret panel shows: the secret, or that it was shown already. */
interface Reveal {
  name: string;
  secret: string | null;
  rotated: boolean;
}

function revealOf(name: string, result: unknown, rotated: boolean): Reveal {
  const parsed = WebhookSecretResult.safeParse(result);
  return { name, secret: parsed.success ? signingSecretOf(parsed.data) : null, rotated };
}

function SecretPanel({ reveal, onDone }: { reveal: Reveal; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div data-testid="webhook-secret-panel" className="flex flex-col gap-2 rounded-md bg-hover p-3">
      <div className="text-ui font-medium text-fg">
        {reveal.rotated ? 'New signing secret' : 'Signing secret'} for {reveal.name}
      </div>
      {reveal.secret ? (
        <>
          <p className="text-xs text-fg-tertiary">
            Copy it now. It is shown only this once; if you lose it, rotate the secret to get a new
            one.{reveal.rotated ? ' The old secret stopped working.' : ''}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <code
              data-testid="webhook-secret"
              className="min-w-0 flex-1 rounded-md bg-panel px-2 py-1 font-mono text-xs break-all text-fg"
            >
              {reveal.secret}
            </code>
            <Button
              size="sm"
              variant="outline"
              data-testid="webhook-secret-copy"
              onClick={() => {
                void navigator.clipboard
                  .writeText(reveal.secret ?? '')
                  .then(() => setCopied(true))
                  .catch(() =>
                    toast.error('Couldn’t copy. Select the secret and copy it by hand.'),
                  );
              }}
            >
              <IconCopy aria-hidden />
              {copied ? 'Copied' : 'Copy'}
            </Button>
          </div>
        </>
      ) : (
        <p data-testid="webhook-secret-shown" className="text-ui text-fg-tertiary">
          The signing secret was already shown. Rotate it to get a new one.
        </p>
      )}
      <div>
        <Button size="sm" data-testid="webhook-secret-done" onClick={onDone}>
          {reveal.secret ? 'I’ve saved it' : 'Close'}
        </Button>
      </div>
    </div>
  );
}

function EndpointForm({
  endpoint,
  onDone,
  onCreated,
}: {
  /** The endpoint being edited; null for a new one. */
  endpoint: WebhookEndpoint | null;
  onDone: () => void;
  onCreated: (reveal: Reveal) => void;
}) {
  const ids = useId();
  const capabilities = useCapabilities();
  const [name, setName] = useState(endpoint?.name ?? '');
  const [url, setUrl] = useState(endpoint?.url ?? '');
  const [header, setHeader] = useState('');
  const [removeHeader, setRemoveHeader] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasHeader = removeHeader
    ? header !== ''
    : header !== '' || endpoint?.hasAuthHeader === true;
  const warnings = webhookWarnings({
    url,
    hasAuthHeader: hasHeader,
    deployment: capabilities.data?.deployment,
  });
  const valid = name.trim() !== '' && url.trim() !== '';

  const save = async () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      if (endpoint) {
        await runAiCommand(AI_COMMANDS.updateWebhook, {
          id: endpoint.id,
          expectedRevision: endpoint.revision,
          ...(name.trim() !== endpoint.name ? { name: name.trim() } : {}),
          ...(url.trim() !== endpoint.url ? { url: url.trim() } : {}),
          ...(header !== '' ? { authHeader: header } : removeHeader ? { authHeader: null } : {}),
        });
        toast.success('Webhook saved');
        onDone();
      } else {
        const result = await runAiCommand(AI_COMMANDS.createWebhook, {
          id: newId('awh'),
          name: name.trim(),
          url: url.trim(),
          ...(header !== '' ? { authHeader: header } : {}),
        });
        onCreated(revealOf(name.trim(), result, false));
        onDone();
      }
    } catch (failure) {
      setError(describeAiError(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <EditorForm
      data-testid="webhook-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {endpoint ? null : (
        <TitleInput
          id={`${ids}-name`}
          aria-label="Name"
          data-testid="webhook-name"
          value={name}
          maxLength={120}
          placeholder="Webhook name"
          onChange={(event) => setName(event.target.value)}
          autoFocus
        />
      )}
      <Properties>
        {endpoint ? (
          <PropertyRow label="Name" htmlFor={`${ids}-name`}>
            <Input
              id={`${ids}-name`}
              data-testid="webhook-name"
              value={name}
              maxLength={120}
              onChange={(event) => setName(event.target.value)}
            />
          </PropertyRow>
        ) : null}
        <PropertyRow label="Address" htmlFor={`${ids}-url`}>
          <Input
            id={`${ids}-url`}
            data-testid="webhook-url"
            type="url"
            value={url}
            placeholder="https://example.com/hooks/cophrase"
            onChange={(event) => setUrl(event.target.value)}
          />
        </PropertyRow>
        <PropertyRow
          label="Authorization"
          htmlFor={`${ids}-header`}
          hint={
            endpoint?.hasAuthHeader
              ? 'A header is stored, encrypted. Type to replace it; it is never shown again.'
              : 'Optional. Stored encrypted on the server and never shown again.'
          }
        >
          <Input
            id={`${ids}-header`}
            data-testid="webhook-auth"
            type="password"
            autoComplete="off"
            value={header}
            placeholder={endpoint?.hasAuthHeader ? '••••••••' : 'Bearer …'}
            onChange={(event) => setHeader(event.target.value)}
          />
          {endpoint?.hasAuthHeader && header === '' ? (
            <CheckLabel
              data-testid="webhook-remove-auth"
              className="text-fg-secondary"
              checked={removeHeader}
              onChange={(event) => setRemoveHeader(event.target.checked)}
            >
              Remove the stored header
            </CheckLabel>
          ) : null}
        </PropertyRow>
      </Properties>
      {warnings.map((warning) => (
        <InlineNotice
          key={warning}
          data-testid="webhook-warning"
          icon={<IconAlertTriangle aria-hidden />}
        >
          {warning}
        </InlineNotice>
      ))}
      {error ? (
        <p role="alert" data-testid="webhook-error" className="text-ui text-destructive">
          {error}
        </p>
      ) : null}
      <EditorActions>
        <SaveButton disabled={busy || !valid} data-testid="webhook-save">
          {endpoint ? 'Save' : 'Add webhook'}
        </SaveButton>
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </EditorActions>
    </EditorForm>
  );
}

function EndpointRow({
  endpoint,
  editing,
  editForm,
  onEdit,
  onSecret,
}: {
  endpoint: WebhookEndpoint;
  editing: boolean;
  editForm: React.ReactNode;
  onEdit: () => void;
  onSecret: (reveal: Reveal) => void;
}) {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<WebhookTestResult | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const test = async () => {
    setTesting(true);
    setFailure(null);
    try {
      setResult(await testWebhook(endpoint.id));
    } catch (error) {
      setResult(null);
      setFailure(describeAiError(error));
    } finally {
      setTesting(false);
    }
  };
  const report = (title: string) => (error: unknown) =>
    toast.error(title, { description: describeAiError(error) });
  /** Reports the refusal and rethrows, so a confirm dialog stays open. */
  const failed = (title: string) => (error: unknown) => {
    report(title)(error);
    throw error;
  };

  return (
    <Row
      data-testid="webhook-row"
      data-webhook={endpoint.id}
      title={<span data-testid="webhook-row-name">{endpoint.name}</span>}
      badges={
        <Badge
          variant={endpoint.status === 'ok' ? 'secondary' : 'destructive'}
          data-testid="webhook-status"
          data-status={endpoint.status}
        >
          {webhookStatusText(endpoint)}
        </Badge>
      }
      meta={`${endpoint.url}${endpoint.hasAuthHeader ? ' · Authorization header stored' : ''}`}
      onOpen={onEdit}
      openLabel={`Edit ${endpoint.name}`}
      open={editing}
      below={editForm}
      actions={
        <>
          <Button
            size="icon-sm"
            variant="ghost"
            data-testid="webhook-test"
            aria-label={`Send a test to ${endpoint.name}`}
            title="Send test"
            disabled={testing}
            onClick={() => void test()}
          >
            <IconSend stroke={1.75} />
          </Button>
          {endpoint.status !== 'disabled' ? (
            <Button
              size="icon-sm"
              variant="ghost"
              data-testid="webhook-turn-off"
              aria-label={`Turn off ${endpoint.name}`}
              title="Turn off"
              onClick={() =>
                void runAiCommand(AI_COMMANDS.updateWebhook, {
                  id: endpoint.id,
                  expectedRevision: endpoint.revision,
                  status: 'disabled',
                }).catch(report('Couldn’t turn it off'))
              }
            >
              <IconPlayerPause stroke={1.75} />
            </Button>
          ) : null}
          <RowConfirm
            icon={<IconKey stroke={1.75} />}
            ariaLabel={`Rotate the secret of ${endpoint.name}`}
            title={`Rotate the signing secret of “${endpoint.name}”?`}
            description="The old secret stops signing at once, so the receiver rejects deliveries until you give it the new one. The new secret is shown once."
            confirmLabel="Rotate secret"
            onConfirm={async () => {
              const answer = await runAiCommand(AI_COMMANDS.rotateWebhookSecret, {
                id: endpoint.id,
              }).catch(failed('Couldn’t rotate the secret'));
              onSecret(revealOf(endpoint.name, answer, true));
            }}
          />
          <RowDelete
            ariaLabel={`Delete ${endpoint.name}`}
            title={`Delete “${endpoint.name}”?`}
            description="Automations that deliver to it keep the step, and its deliveries then fail until you pick another webhook."
            confirmLabel="Delete webhook"
            onConfirm={() =>
              runAiCommand(AI_COMMANDS.deleteWebhook, { id: endpoint.id }).catch(
                failed('Couldn’t delete the webhook'),
              )
            }
          />
        </>
      }
      trailing={
        endpoint.status !== 'ok' ? (
          <Button
            size="xs"
            variant="outline"
            data-testid="webhook-reenable"
            onClick={() =>
              void runAiCommand(AI_COMMANDS.updateWebhook, {
                id: endpoint.id,
                expectedRevision: endpoint.revision,
                status: 'ok',
              })
                .then(() => toast.success('Webhook turned back on'))
                .catch(report('Couldn’t turn it on'))
            }
          >
            Turn back on
          </Button>
        ) : undefined
      }
    >
      {endpoint.status !== 'ok' ? (
        <span className="text-xs text-destructive" data-testid="webhook-failure">
          {endpoint.lastErrorCode
            ? webhookCodeText(endpoint.lastErrorCode)
            : endpoint.status === 'disabled'
              ? 'Turned off. Nothing is delivered to it.'
              : 'Recent deliveries failed.'}
        </span>
      ) : null}
      {testing ? <span className="text-xs text-fg-tertiary">Sending a test…</span> : null}
      {result ? (
        <span
          role="status"
          data-testid="webhook-test-result"
          data-ok={result.ok}
          className={result.ok ? 'text-xs text-fg-secondary' : 'text-xs text-destructive'}
        >
          {webhookTestText(result)}
        </span>
      ) : null}
      {failure ? (
        <span role="alert" data-testid="webhook-test-error" className="text-xs text-destructive">
          {failure}
        </span>
      ) : null}
    </Row>
  );
}

export function WebhooksCard() {
  const { webhooks, ready } = useWebhooks();
  const capabilities = useCapabilities();
  const [form, setForm] = useState<{ endpoint: WebhookEndpoint | null } | null>(null);
  const [reveal, setReveal] = useState<Reveal | null>(null);
  // Endpoints can subscribe to pipeline events only where the server offers it.
  const events = capabilities.data?.capabilities.ai?.webhookSubscriptions === true;
  return (
    <>
      <Section
        data-testid="webhooks"
        title="Endpoints"
        description="Places an automation can send a signed notice to: a ticket system, a chat bot, your own script."
        action={
          <Button
            size="sm"
            data-testid="webhook-add"
            disabled={form !== null}
            onClick={() => setForm({ endpoint: null })}
          >
            <IconPlus stroke={1.75} />
            Add webhook
          </Button>
        }
      >
        {reveal ? (
          <div className="pb-2">
            <SecretPanel reveal={reveal} onDone={() => setReveal(null)} />
          </div>
        ) : null}
        {form?.endpoint === null ? (
          <div className="-mx-2 mb-2 rounded-md bg-hover/60 p-2">
            <EndpointForm endpoint={null} onDone={() => setForm(null)} onCreated={setReveal} />
          </div>
        ) : null}
        {!ready ? (
          <SkeletonRows count={2} />
        ) : webhooks.length === 0 ? (
          form === null ? (
            <EmptyLine
              data-testid="webhooks-empty"
              icon={<IconWebhook stroke={1.5} />}
              title="No webhooks yet"
              action={
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="webhook-add-empty"
                  onClick={() => setForm({ endpoint: null })}
                >
                  <IconPlus aria-hidden />
                  Add webhook
                </Button>
              }
            >
              Add an endpoint to send events to your own systems.
            </EmptyLine>
          ) : null
        ) : (
          <Rows>
            {webhooks.map((endpoint) => (
              <EndpointRow
                key={endpoint.id}
                endpoint={endpoint}
                editing={form?.endpoint?.id === endpoint.id}
                onEdit={() => setForm(form?.endpoint?.id === endpoint.id ? null : { endpoint })}
                editForm={
                  <EndpointForm
                    endpoint={endpoint}
                    onDone={() => setForm(null)}
                    onCreated={setReveal}
                  />
                }
                onSecret={setReveal}
              />
            ))}
          </Rows>
        )}
      </Section>
      {events && ready ? <WebhookEventsSection webhooks={webhooks} /> : null}
      <p className="flex gap-2 px-1 text-xs text-fg-tertiary" data-testid="webhook-content-note">
        <IconShieldLock aria-hidden className="mt-px size-3.5 shrink-0" stroke={1.75} />
        <span>
          A delivery carries only ids, times and names, signed with the endpoint’s secret. A step or
          an event subscription that includes message content also sends the sender, recipients,
          subject and text, so add only receivers you trust.
        </span>
      </p>
    </>
  );
}
