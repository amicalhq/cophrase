// SPDX-License-Identifier: AGPL-3.0-only

// AI settings (synced: `user_settings.ai`, plus the `ai_provider` rows): what installed extensions
// add first, then providers, the model for each tier, the approval policy, the user instruction,
// and the data-sharing acknowledgement.
// It also links to Activity, the log of what AI did.
import { Button, SettingsField as Field, SkeletonRows } from '@cophrase/ui';
import { toast } from '@cophrase/ui';
import { Link } from '@tanstack/react-router';
import { Section } from '../../ai/parts.tsx';
import { Region } from '../../extension/use.tsx';
import { useAiSettings } from '../../ai/settings/data.ts';
import {
  DataSharingCard,
  InstructionCard,
  ModelsCard,
  PolicyCard,
} from '../../ai/settings/models-card.tsx';
import { ProvidersCard } from '../../ai/settings/providers-card.tsx';
import { AiUnavailable, useAiGate } from '../../ai/settings/gate.tsx';
import { describeAiError } from '../../ai/settings/api.ts';

/** Where to see what AI did: its activity log (also in ⌘K). */
function ActivityCard() {
  return (
    <Section title="Activity">
      <Field
        label="What AI did"
        description="Every run, why it ran, and what it changed, newest first."
      >
        <Button
          size="sm"
          variant="outline"
          nativeButton={false}
          data-testid="settings-ai-activity"
          render={<Link to="/activity" />}
        >
          Open activity
        </Button>
      </Field>
    </Section>
  );
}

function AiSettingsBody() {
  const { value: settings, ready, patch } = useAiSettings();
  const save = (next: Parameters<typeof patch>[0]) =>
    patch(next).catch((error: unknown) => {
      toast.error('Couldn’t save', { description: describeAiError(error) });
      throw error;
    });
  if (!ready) return <SkeletonRows count={4} />;
  return (
    <>
      <Region name="settings.ai" settings={settings} save={save} />
      <ProvidersCard settings={settings} />
      {/* Starts again from the saved tiers when they change elsewhere (a card above, another tab). */}
      <ModelsCard key={JSON.stringify(settings.tiers)} settings={settings} save={save} />
      <DataSharingCard settings={settings} save={save} />
      <PolicyCard settings={settings} save={save} />
      <ActivityCard />
      <InstructionCard settings={settings} save={save} />
    </>
  );
}

export function AiSettingsPage() {
  const gate = useAiGate();
  if (!gate.available) return <AiUnavailable loading={gate.loading} />;
  return <AiSettingsBody />;
}
