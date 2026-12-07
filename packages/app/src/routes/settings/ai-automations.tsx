// SPDX-License-Identifier: AGPL-3.0-only

// Settings > Automations and Settings > Daily brief.
import { AutomationsPage } from '../../ai/automations/page.tsx';
import { DailyBriefPage } from '../../ai/automations/daily-brief.tsx';
import { AiUnavailable, useAiGate } from '../../ai/settings/gate.tsx';

export function AutomationsSettingsPage() {
  const gate = useAiGate();
  if (!gate.available) return <AiUnavailable loading={gate.loading} />;
  return <AutomationsPage />;
}

export function DailyBriefSettingsPage() {
  const gate = useAiGate();
  if (!gate.available) return <AiUnavailable loading={gate.loading} />;
  return <DailyBriefPage />;
}
