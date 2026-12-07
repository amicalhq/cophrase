// SPDX-License-Identifier: AGPL-3.0-only

// Compose settings (synced: `user_settings.compose` and `user_settings.general`): the undo-send
// delay, what Reply does by default, and the time zone for dates CoPhrase writes into mail
// (quote attributions) and for scheduled sends and reminders.
import { UNDO_SEND_SECONDS, defaultUserSetting } from '@cophrase/contracts';
import {
  Card,
  CardRow,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SettingsSection,
  ToggleGroup,
  ToggleGroupItem,
  toast,
} from '@cophrase/ui';
import { useId, useMemo } from 'react';
import { useCapabilities } from '../../data.ts';
import { useUserSetting } from '../../settings.ts';
import { userMessage } from '../../errors.ts';

const DEFAULT_COMPOSE = defaultUserSetting('compose');
const DEFAULT_GENERAL = defaultUserSetting('general');
/** The select value for "no zone" (stored as null: the host's zone). */
const SYSTEM_ZONE = 'system';

function deviceZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function timeZones(current: string | null): string[] {
  const zones = new Set<string>(
    typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [],
  );
  zones.add('UTC');
  if (current) zones.add(current);
  return [...zones].sort();
}

const failed = (error: unknown) =>
  toast.error('Couldn’t save', {
    description: userMessage(error),
  });

export function ComposeSettingsPage() {
  const ids = useId();
  const { value: compose, patch } = useUserSetting('compose', DEFAULT_COMPOSE);
  const { value: general, patch: patchGeneral } = useUserSetting('general', DEFAULT_GENERAL);
  const zones = useMemo(() => timeZones(general.timeZone), [general.timeZone]);
  // No zone (null) means the host's: the computer itself on the built-in server, the server's own
  // zone where it reports a `remote` deployment. There "This computer's" stores the device's zone
  // explicitly.
  const remote = useCapabilities().data?.deployment === 'remote';
  const device = deviceZone();
  const hostLabel = remote ? 'Server’s time zone' : `This computer’s (${device})`;
  const listed = remote ? zones.filter((zone) => zone !== device) : zones;

  return (
    <>
      <SettingsSection title="Sending">
        <Card>
          <CardRow
            label="Undo send"
            description="How long a sent message waits, so you can take it back."
          >
            <ToggleGroup
              aria-label="Undo send delay"
              data-testid="undo-send"
              variant="segmented"
              size="sm"
              value={[String(compose.undoSendSeconds)]}
              onValueChange={(value: string[]) => {
                const seconds = Number(value[0]);
                const next = UNDO_SEND_SECONDS.find((choice) => choice === seconds);
                if (next !== undefined) void patch({ undoSendSeconds: next }).catch(failed);
              }}
            >
              {UNDO_SEND_SECONDS.map((seconds) => (
                <ToggleGroupItem key={seconds} value={String(seconds)}>
                  {seconds === 0 ? 'Off' : `${seconds} s`}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </CardRow>
          <CardRow label="Reply" description="What R and Reply do. The other is always a key away.">
            <ToggleGroup
              aria-label="Default reply"
              data-testid="default-reply"
              variant="segmented"
              size="sm"
              value={[compose.defaultReply]}
              onValueChange={(value: string[]) => {
                const next = value[0];
                if (next === 'reply' || next === 'reply_all')
                  void patch({ defaultReply: next }).catch(failed);
              }}
            >
              <ToggleGroupItem value="reply">Reply</ToggleGroupItem>
              <ToggleGroupItem value="reply_all">Reply all</ToggleGroupItem>
            </ToggleGroup>
          </CardRow>
        </Card>
      </SettingsSection>

      <SettingsSection title="Time zone">
        <Card>
          <CardRow
            label="Time zone"
            description="For “On … wrote:” lines, scheduled sends and reminders."
            htmlFor={`${ids}-zone`}
          >
            <Select
              items={{
                [SYSTEM_ZONE]: hostLabel,
                ...(remote ? { [device]: `This computer’s (${device})` } : {}),
                ...Object.fromEntries(listed.map((zone) => [zone, zone])),
              }}
              value={general.timeZone ?? SYSTEM_ZONE}
              onValueChange={(zone) => {
                if (typeof zone !== 'string') return;
                void patchGeneral({ timeZone: zone === SYSTEM_ZONE ? null : zone }).catch(failed);
              }}
            >
              <SelectTrigger
                id={`${ids}-zone`}
                size="sm"
                className="w-56 max-w-full"
                aria-label="Time zone"
                data-testid="time-zone"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={SYSTEM_ZONE}>{hostLabel}</SelectItem>
                {remote ? <SelectItem value={device}>This computer’s ({device})</SelectItem> : null}
                {listed.map((zone) => (
                  <SelectItem key={zone} value={zone}>
                    {zone}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </CardRow>
        </Card>
      </SettingsSection>
    </>
  );
}
