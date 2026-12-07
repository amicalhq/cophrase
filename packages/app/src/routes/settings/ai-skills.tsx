// SPDX-License-Identifier: AGPL-3.0-only

// Settings > Skills.
import { SkillsPage } from '../../ai/skills/page.tsx';
import { AiUnavailable, useAiGate } from '../../ai/settings/gate.tsx';

export function SkillsSettingsPage() {
  const gate = useAiGate();
  if (!gate.available) return <AiUnavailable loading={gate.loading} />;
  return <SkillsPage />;
}
