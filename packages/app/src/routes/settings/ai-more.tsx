// SPDX-License-Identifier: AGPL-3.0-only

// Settings > Memories, Semantic search and Webhooks. Each waits for the AI module.
import { MemoriesPage } from '../../ai/settings/memories.tsx';
import { AiUnavailable, useAiGate } from '../../ai/settings/gate.tsx';
import { SemanticSearchCard } from '../../ai/settings/semantic-search.tsx';
import { WebhooksCard } from '../../ai/settings/webhooks.tsx';

export function MemoriesSettingsPage() {
  const gate = useAiGate();
  if (!gate.available) return <AiUnavailable loading={gate.loading} />;
  return <MemoriesPage />;
}

export function SemanticSearchSettingsPage() {
  const gate = useAiGate();
  if (!gate.available) return <AiUnavailable loading={gate.loading} />;
  return <SemanticSearchCard />;
}

export function WebhooksSettingsPage() {
  const gate = useAiGate();
  if (!gate.available) return <AiUnavailable loading={gate.loading} />;
  return <WebhooksCard />;
}
