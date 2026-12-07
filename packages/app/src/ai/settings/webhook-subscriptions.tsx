// SPDX-License-Identifier: AGPL-3.0-only

// Settings > Webhooks, "Events": subscribes an endpoint to pipeline events (new mail, sent mail,
// automation runs, suggestions), with an opt-in for message content, and shows each endpoint's
// last event delivery. Shown when the server reports `ai.webhookSubscriptions`.
import {
  AI_COMMANDS,
  type WebhookEndpoint,
  type WebhookEventType,
  type WebhookSubscription,
} from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { Badge, Button, InlineNotice, toast } from '@cophrase/ui';
import { IconAlertTriangle } from '@tabler/icons-react';
import { useState } from 'react';
import { CheckLabel, EditorActions, EmptyLine, Row, Rows, SaveButton, Section } from '../parts.tsx';
import { describeAiError, runAiCommand } from './api.ts';
import { useWebhookSubscriptions } from './memory-webhook-data.ts';
import {
  lastDeliveryText,
  subscribedEventsText,
  WEBHOOK_EVENT_LABELS,
  WEBHOOK_EVENT_ORDER,
} from './webhook-events.ts';

const CONTENT_WARNING =
  'New and sent mail events then carry the sender, recipients, subject and text of the mail.';

function SubscriptionEditor({
  endpoint,
  subscription,
  onDone,
}: {
  endpoint: WebhookEndpoint;
  subscription: WebhookSubscription | undefined;
  onDone: () => void;
}) {
  const [types, setTypes] = useState<WebhookEventType[]>(subscription?.eventTypes ?? []);
  const [content, setContent] = useState(subscription?.includeContent ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggle = (type: WebhookEventType, on: boolean) =>
    setTypes((current) =>
      on ? [...current.filter((t) => t !== type), type] : current.filter((t) => t !== type),
    );

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      if (types.length === 0) {
        if (subscription) {
          await runAiCommand(AI_COMMANDS.deleteWebhookSubscription, { id: subscription.id });
        }
      } else if (subscription) {
        await runAiCommand(AI_COMMANDS.updateWebhookSubscription, {
          id: subscription.id,
          expectedRevision: subscription.settingsRevision,
          eventTypes: types,
          includeContent: content,
        });
      } else {
        await runAiCommand(AI_COMMANDS.createWebhookSubscription, {
          id: newId('aws'),
          endpointId: endpoint.id,
          eventTypes: types,
          includeContent: content,
        });
      }
      toast.success(types.length === 0 ? 'Events turned off' : 'Events saved');
      onDone();
    } catch (failure) {
      setError(describeAiError(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      data-testid="webhook-events-form"
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <fieldset className="flex flex-col gap-1.5">
        <legend className="pb-1 text-xs text-fg-tertiary">Send a signed notice when</legend>
        {WEBHOOK_EVENT_ORDER.map((type) => (
          <CheckLabel
            key={type}
            data-testid="webhook-event-type"
            data-event-type={type}
            checked={types.includes(type)}
            onChange={(event) => toggle(type, event.target.checked)}
          >
            {WEBHOOK_EVENT_LABELS[type]}
          </CheckLabel>
        ))}
      </fieldset>
      <CheckLabel
        data-testid="webhook-events-content"
        checked={content}
        disabled={types.length === 0}
        onChange={(event) => setContent(event.target.checked)}
      >
        Include message content
      </CheckLabel>
      {content && types.length > 0 ? (
        <InlineNotice data-testid="webhook-events-warning" icon={<IconAlertTriangle aria-hidden />}>
          {CONTENT_WARNING}
        </InlineNotice>
      ) : null}
      {error ? (
        <p role="alert" data-testid="webhook-events-error" className="text-ui text-destructive">
          {error}
        </p>
      ) : null}
      <EditorActions>
        <SaveButton disabled={busy} data-testid="webhook-events-save">
          Save
        </SaveButton>
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </EditorActions>
    </form>
  );
}

function lastBadge(subscription: WebhookSubscription | undefined) {
  const last = subscription?.lastDelivery;
  if (!last) return null;
  return (
    <Badge
      variant={last.outcome === 'failed' ? 'destructive' : 'secondary'}
      data-testid="webhook-events-last"
      data-outcome={last.outcome}
    >
      {last.outcome === 'delivered'
        ? 'Delivered'
        : last.outcome === 'retrying'
          ? 'Retrying'
          : 'Failed'}
    </Badge>
  );
}

export function WebhookEventsSection({ webhooks }: { webhooks: WebhookEndpoint[] }) {
  const { byEndpoint } = useWebhookSubscriptions();
  const [open, setOpen] = useState<string | null>(null);
  return (
    <Section
      data-testid="webhook-events"
      title="Events"
      description="Send new mail, sent mail, automation runs and suggestions to an endpoint as they happen."
    >
      {webhooks.length === 0 ? (
        <EmptyLine data-testid="webhook-events-empty">
          Add an endpoint first, then choose its events here.
        </EmptyLine>
      ) : (
        <Rows>
          {webhooks.map((endpoint) => {
            const subscription = byEndpoint.get(endpoint.id);
            return (
              <Row
                key={endpoint.id}
                data-testid="webhook-events-row"
                data-webhook={endpoint.id}
                title={endpoint.name}
                badges={lastBadge(subscription)}
                meta={subscribedEventsText(subscription)}
                onOpen={() => setOpen(open === endpoint.id ? null : endpoint.id)}
                openLabel={`Choose events for ${endpoint.name}`}
                openTestId="webhook-events-open"
                open={open === endpoint.id}
                below={
                  <SubscriptionEditor
                    endpoint={endpoint}
                    subscription={subscription}
                    onDone={() => setOpen(null)}
                  />
                }
              >
                {subscription ? (
                  <span
                    data-testid="webhook-events-status"
                    className={
                      subscription.lastDelivery?.outcome === 'failed'
                        ? 'text-xs text-destructive'
                        : 'text-xs text-fg-tertiary'
                    }
                  >
                    {lastDeliveryText(subscription.lastDelivery)}
                  </span>
                ) : null}
              </Row>
            );
          })}
        </Rows>
      )}
    </Section>
  );
}
