// SPDX-License-Identifier: AGPL-3.0-only

// Calls the AI screens make: commands that keep the server's refusal code, and the read endpoints
// (`/v1/ai/...`). The synced entities (providers, automations, briefs, AI state, app labels) are
// in `data.ts`.
//
// WP C2 (settings, labels, automations, Activity). Another package may add shared AI client hooks
// under `packages/client/src/ai/`; reconcile at merge.
import type { ApiClient } from '@cophrase/client';
import {
  ActivityPage,
  ActivityRunDetail,
  AutomationPresetList,
  LabelPresetList,
  LabelPreview,
  ProviderTestResult,
  WebhookTestResult,
  type LabelPreset,
} from '@cophrase/contracts';
import { currentSettingsScope, settingsApi } from '../../workspace/scope.tsx';
import { apiFor, isMultiWorkspace, workspaceSet } from '../../workspace/set.ts';
import { apiForThread, existingMailStore } from '../../mail/store.ts';
import { userMessage } from '../../errors.ts';
import { CommandError, refusalInfo } from '../../command-error.ts';

/** Sends a command; a rejection throws a `CommandError`. */
export async function runAiCommand<T = unknown>(type: string, payload: object): Promise<T> {
  const response = await settingsApi().commands.send({ type, payload });
  if (response.status === 'rejected') throw new CommandError(response.error);
  return response.result as T;
}

/** Plain, short text for every refusal the AI screens can meet. */
export function describeAiError(error: unknown): string {
  const { code, reason } = refusalInfo(error);
  if (reason === 'ai_label_limit')
    return 'You have 30 AI labels, the most there can be. Remove or turn off one to add another.';
  if (reason === 'classify_request_too_large')
    return 'Your AI labels’ questions together are too long. Shorten an instruction or remove a label.';
  if (reason === 'too_frequent')
    return 'That schedule runs too often. Runs must be at least 15 minutes apart.';
  if (reason === 'scheduled_automation_limit')
    return 'You have 20 scheduled automations, the most there can be. Remove one to add another.';
  if (reason === 'not_configured')
    return 'AI isn’t set up yet. Add a provider and choose a model in AI settings.';
  const specific = describeFeatureRefusal(reason);
  if (specific) return specific;
  if (reason === 'organization_label') return 'Your organization’s labels can’t be changed here.';
  if (code === 'forbidden') return 'You can’t change that.';
  if (code === 'capability_unavailable') return 'AI can’t run right now. Check AI settings.';
  if (code === 'rate_limited') return 'Too many requests. Try again in a moment.';
  if (code === 'not_found') return 'That no longer exists.';
  return userMessage(error);
}

/** Refusals of semantic search, memories, webhooks and label mirrors, by their extra code. */
function describeFeatureRefusal(reason: string | undefined): string | undefined {
  switch (reason) {
    case 'not_acknowledged':
      return 'Turn on semantic search first, and agree to what it sends.';
    case 'unsupported_model':
      return 'That model doesn’t produce 768-dimension embeddings. Pick one from the list.';
    case 'provider_auth':
      return 'The provider didn’t accept the key.';
    case 'nothing_to_read':
      return 'There’s nothing to read yet. Send a few emails first, then try again.';
    case 'memory_limit':
      return 'You have 100 memories, the most there can be. Delete one to add another.';
    case 'webhook_limit':
      return 'You have 20 webhooks, the most there can be. Delete one to add another.';
    case 'subscription_limit':
      return 'Events go to at most 10 endpoints. Turn them off on one to choose another.';
    case 'subscription_exists':
      return 'This endpoint’s events changed meanwhile. Open it again and retry.';
    case 'not_https':
      return 'This server only sends webhooks to https: addresses.';
    case 'blocked_address':
      return 'This server doesn’t send webhooks to private or local addresses.';
    case 'no_address':
      return 'That address can’t be found.';
    case 'invalid_url':
    case 'not_http':
      return 'Enter a full web address, like https://example.com/hook.';
    case 'credentials':
      return 'Leave the user name and password out of the address; use the Authorization header.';
    case 'invalid_output':
      return 'Nothing could be proposed. Try again later.';
    default:
      return undefined;
  }
}

const client = () => settingsApi();

export function testWebhook(endpointId: string): Promise<WebhookTestResult> {
  return client().request(WebhookTestResult, 'POST', `/v1/ai/webhooks/${endpointId}/test`, {});
}

export function testProvider(providerId: string, model: string): Promise<ProviderTestResult> {
  return client().request(ProviderTestResult, 'POST', `/v1/ai/providers/${providerId}/test`, {
    model,
  });
}

export async function labelPresets(): Promise<LabelPreset[]> {
  return (await client().request(LabelPresetList, 'GET', '/v1/ai/labels/presets')).presets;
}

export function automationPresets() {
  return client().request(AutomationPresetList, 'GET', '/v1/ai/automations/presets');
}

export function labelPreview(labelId: string, limit = 20): Promise<LabelPreview> {
  return client().request(LabelPreview, 'GET', `/v1/ai/labels/${labelId}/preview?limit=${limit}`);
}

export interface ActivityFilters {
  threadId?: string | undefined;
  ruleId?: string | undefined;
  state?: string | undefined;
  cursor?: string | undefined;
}

/** One workspace's activity page (the settings scope's client, or a named one). */
function activityIn(api: ApiClient, filters: ActivityFilters): Promise<ActivityPage> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filters) as [string, string | undefined][])
    if (value) query.set(key, value);
  const text = query.toString();
  return api.request(ActivityPage, 'GET', `/v1/ai/activity${text ? `?${text}` : ''}`);
}

/**
 * AI's log. Several workspaces (outside a workspace's settings): every workspace's, merged
 * newest first, each entry tagged with its workspace; the cursor carries each workspace's own
 * (`null` once it has no older runs). One workspace refusing doesn't hide the others.
 */
export async function activityPage(filters: ActivityFilters): Promise<ActivityPage> {
  if (!isMultiWorkspace() || currentSettingsScope().key !== '')
    return activityIn(client(), filters);
  const cursors = filters.cursor
    ? (JSON.parse(filters.cursor) as Record<string, string | null>)
    : undefined;
  const entries = workspaceSet()
    .entries()
    .filter((entry) => !cursors || typeof cursors[entry.organizationId] === 'string');
  const answers = await Promise.allSettled(
    entries.map((entry) =>
      activityIn(entry.api, {
        ...filters,
        cursor: cursors?.[entry.organizationId] ?? undefined,
      }),
    ),
  );
  if (answers.length > 0 && answers.every((answer) => answer.status === 'rejected'))
    throw (answers[0] as PromiseRejectedResult).reason;
  const next: Record<string, string | null> = {};
  const runs: ActivityPage['runs'] = [];
  answers.forEach((answer, index) => {
    if (answer.status === 'rejected') return;
    const organizationId = entries[index]!.organizationId;
    next[organizationId] = answer.value.next;
    // The threads it lists open in its workspace.
    existingMailStore()?.workspaces?.registry.recordThreads(
      organizationId,
      answer.value.runs.flatMap((run) => run.threads),
    );
    for (const run of answer.value.runs) runs.push({ ...run, organizationId } as typeof run);
  });
  runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const more = Object.values(next).some((cursor) => cursor !== null);
  return { runs, next: more ? JSON.stringify(next) : null };
}

export function threadActivity(threadId: string, cursor?: string): Promise<ActivityPage> {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
  // In the thread's workspace (several workspaces).
  const api = currentSettingsScope().key !== '' ? client() : apiForThread(threadId);
  return api.request(ActivityPage, 'GET', `/v1/ai/threads/${threadId}/activity${query}`);
}

/** One run's detail, in the workspace it ran in (`organizationId`, several workspaces). */
export function runDetail(runId: string, organizationId?: string): Promise<ActivityRunDetail> {
  const api = organizationId ? apiFor(organizationId) : client();
  return api.request(ActivityRunDetail, 'GET', `/v1/ai/runs/${runId}`);
}
