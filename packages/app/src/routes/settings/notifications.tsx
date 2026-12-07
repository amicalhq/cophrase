// SPDX-License-Identifier: AGPL-3.0-only

// Notification and Screener settings (synced: `user_settings.notifications`, `.screener`).
import { defaultUserSetting, type UserSettingValue } from '@cophrase/contracts';
import {
  Button,
  Card,
  CardRow,
  Input,
  MailboxDot,
  SettingsSection,
  Switch,
  ToggleGroup,
  ToggleGroupItem,
} from '@cophrase/ui';
import { useId, useState } from 'react';
import {
  browserNotificationPermission,
  requestBrowserNotifications,
} from '../../notifications/web-notifier.tsx';
import { useMailboxes } from '../../mail/hooks.ts';
import { useUserSetting } from '../../settings.ts';

type Notifications = UserSettingValue<'notifications'>;
const DEFAULT_NOTIFICATIONS = defaultUserSetting('notifications');
const DEFAULT_SCREENER = defaultUserSetting('screener');

function deviceZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function NotificationsSettingsPage() {
  const ids = useId();
  const { value: settings, patch } = useUserSetting('notifications', DEFAULT_NOTIFICATIONS);
  const { value: screener, set: setScreener } = useUserSetting('screener', DEFAULT_SCREENER);
  const mailboxes = useMailboxes();
  const save = (next: Partial<Notifications>) => void patch(next).catch(() => {});
  const quiet = settings.quietHours;
  const [permission, setPermission] = useState(browserNotificationPermission);

  return (
    <>
      <SettingsSection
        title="New mail"
        description="Inbox mail, check-in summaries and snooze wake-ups. One device notifies per message."
      >
        <Card>
          <CardRow label="Notify me" htmlFor={`${ids}-enabled`}>
            <Switch
              id={`${ids}-enabled`}
              data-testid="notifications-enabled"
              checked={settings.enabled}
              onCheckedChange={(enabled) => save({ enabled })}
            />
          </CardRow>
          {permission !== 'unsupported' && permission !== 'granted' ? (
            <CardRow
              label="Browser notifications"
              description={
                permission === 'denied'
                  ? 'Blocked for this site in your browser settings.'
                  : 'Your browser asks once before CoPhrase can notify.'
              }
            >
              <Button
                size="sm"
                variant="outline"
                disabled={permission === 'denied'}
                onClick={() => void requestBrowserNotifications().then(setPermission)}
              >
                Allow
              </Button>
            </CardRow>
          ) : null}
          <CardRow
            label="Show sender and subject"
            description="Off: notifications only say that new mail arrived."
            htmlFor={`${ids}-content`}
          >
            <Switch
              id={`${ids}-content`}
              checked={settings.showContent}
              onCheckedChange={(showContent) => save({ showContent })}
            />
          </CardRow>
          <CardRow
            label="Quiet hours"
            description="No new-mail notifications in this window, VIPs included."
            htmlFor={`${ids}-quiet`}
          >
            <Switch
              id={`${ids}-quiet`}
              checked={quiet !== null}
              onCheckedChange={(on) =>
                save({
                  quietHours: on ? { start: '22:00', end: '07:00', timeZone: deviceZone() } : null,
                })
              }
            />
          </CardRow>
          {quiet ? (
            <CardRow label="Hours">
              <Input
                type="time"
                aria-label="Quiet from"
                className="h-7 w-32"
                value={quiet.start}
                onChange={(e) => save({ quietHours: { ...quiet, start: e.target.value } })}
              />
              <span className="text-ui text-fg-tertiary">to</span>
              <Input
                type="time"
                aria-label="Quiet until"
                className="h-7 w-32"
                value={quiet.end}
                onChange={(e) => save({ quietHours: { ...quiet, end: e.target.value } })}
              />
            </CardRow>
          ) : null}
        </Card>
      </SettingsSection>

      {mailboxes.entries.length > 0 ? (
        <SettingsSection title="Accounts" description="Which new mail notifies, per account.">
          <Card>
            {mailboxes.entries.map((entry) => (
              <CardRow
                key={entry.mailbox.id}
                label={
                  <span className="flex min-w-0 items-center gap-2">
                    <MailboxDot color={entry.color} />
                    <span className="truncate">{entry.name}</span>
                  </span>
                }
                description={
                  entry.name !== entry.mailbox.address ? entry.mailbox.address : undefined
                }
              >
                <ToggleGroup
                  aria-label={`Notifications for ${entry.mailbox.address}`}
                  variant="segmented"
                  size="sm"
                  value={[settings.mailboxes[entry.mailbox.id] ?? 'all']}
                  onValueChange={(value: string[]) => {
                    const next = value[0] as 'all' | 'vip' | 'none' | undefined;
                    if (next)
                      save({ mailboxes: { ...settings.mailboxes, [entry.mailbox.id]: next } });
                  }}
                >
                  <ToggleGroupItem value="all">All</ToggleGroupItem>
                  <ToggleGroupItem value="vip">VIPs</ToggleGroupItem>
                  <ToggleGroupItem value="none">None</ToggleGroupItem>
                </ToggleGroup>
              </CardRow>
            ))}
          </Card>
        </SettingsSection>
      ) : null}

      <SettingsSection
        title="Screener"
        description="Mail from people you have never written to waits until you allow or block them."
      >
        <Card>
          <CardRow
            label="Screen new senders"
            description="Nothing changes at your provider until you block someone."
            htmlFor={`${ids}-screener`}
          >
            <Switch
              id={`${ids}-screener`}
              data-testid="screener-enabled"
              checked={screener.enabledAt !== null}
              onCheckedChange={(on) =>
                void setScreener({ enabledAt: on ? new Date().toISOString() : null }).catch(
                  () => {},
                )
              }
            />
          </CardRow>
        </Card>
      </SettingsSection>
    </>
  );
}
