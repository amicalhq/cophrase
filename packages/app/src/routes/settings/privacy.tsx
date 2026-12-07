// SPDX-License-Identifier: AGPL-3.0-only

// Privacy settings (synced: `user_settings.privacy`): where sender pictures come from. Every
// source is on by default; lookups happen when mail arrives, on the server or through the lookup
// endpoint it reports (`avatars.lookupUpstream`), never when a message is opened. With every
// switch off the app asks for no picture.
import { avatarsCapability } from '@cophrase/client';
import { defaultUserSetting, type UserSettingValue } from '@cophrase/contracts';
import {
  Button,
  Card,
  CardRow,
  SettingsSection,
  Switch,
  toast,
  ToggleGroup,
  ToggleGroupItem,
} from '@cophrase/ui';
import { useId } from 'react';
import { useCapabilities } from '../../data.ts';
import { userMessage } from '../../errors.ts';
import { extensionTexts } from '../../extension/install.ts';
import { allowChanges } from '../../mail/allow-changes.ts';
import { useMailboxes } from '../../mail/hooks.ts';
import { useUserSetting } from '../../settings.ts';

type Avatars = UserSettingValue<'privacy'>['avatars'];
const DEFAULT_PRIVACY = defaultUserSetting('privacy');

/** What the "Where lookups go" choice says about the lookup endpoint at `host`. */
export interface LookupWords {
  /** Who asks Gravatar and sender websites through the endpoint, as the start of a sentence. */
  name: string;
  choice: string;
  description: string;
}

/** The app's words for the lookup endpoint at `host`, with an extension's in their place. */
export function lookupWords(host: string): LookupWords {
  const texts = extensionTexts().avatarLookup;
  return {
    name: texts.name ?? `The lookup service at ${host}`,
    choice: texts.choice ?? `Through ${host}`,
    description:
      texts.description ??
      `This computer sends ${host} the sender’s domain or a hash of the sender’s address and downloads the picture it finds. Gravatar and sender websites see ${host}, not your IP address.`,
  };
}

export function PrivacySettingsPage() {
  const ids = useId();
  const { value: privacy, patch } = useUserSetting('privacy', DEFAULT_PRIVACY);
  const capabilities = useCapabilities().data;
  const builtIn = capabilities?.deployment === 'embedded';
  // The choice is offered only by the built-in server, and only when it reports a lookup endpoint.
  const upstream = builtIn ? avatarsCapability(capabilities)?.lookupUpstream : undefined;
  const lookup = upstream === undefined ? undefined : lookupWords(new URL(upstream).host);
  const { entries } = useMailboxes();
  // Linked before the contacts grants were asked for: those contacts' photos stay off.
  const needsContacts = entries.filter(
    (entry) =>
      (entry.mailbox.provider === 'gmail' || entry.mailbox.provider === 'microsoft') &&
      entry.mailbox.capabilities.contacts === false &&
      entry.mailbox.status !== 'removing',
  );
  const avatars = privacy.avatars;
  const save = (next: Partial<Avatars>) =>
    void patch({ avatars: { ...avatars, ...next } }).catch((error: unknown) =>
      toast.error('Couldn’t save', { description: userMessage(error) }),
    );
  const overrides = avatars.initials.senders.length + avatars.initials.domains.length;
  const fetcher =
    lookup && avatars.upstream === 'service'
      ? lookup.name
      : builtIn
        ? 'This computer'
        : 'The server';

  return (
    <>
      <SettingsSection
        title="Avatars"
        description="Pictures are found when mail arrives, never when you open it, so senders can’t tell you read their mail. Turn a source off to hide its pictures and stop its lookups."
      >
        <Card>
          <CardRow
            label="Photos from your accounts"
            description="Your own picture and your Google or Microsoft contacts’ and directory photos, read with the access you granted. Nothing is sent anywhere else."
            htmlFor={`${ids}-accounts`}
          >
            <Switch
              id={`${ids}-accounts`}
              data-testid="privacy-account-photos"
              checked={avatars.accountPhotos}
              onCheckedChange={(accountPhotos) => save({ accountPhotos })}
            />
          </CardRow>
          <CardRow
            label="Gravatar"
            description={`Pictures people set up at gravatar.com. ${fetcher} sends Gravatar a hash of the sender’s address; Gravatar never learns your address.`}
            htmlFor={`${ids}-gravatar`}
          >
            <Switch
              id={`${ids}-gravatar`}
              data-testid="privacy-gravatar"
              checked={avatars.gravatar}
              onCheckedChange={(gravatar) => save({ gravatar })}
            />
          </CardRow>
          <CardRow
            label="Company logos"
            description={`Logos of verified senders, from the company’s published logo (BIMI) or its website icon. ${fetcher} asks the sender’s domain, at most once a month; never for Spam or personal mail domains.`}
            htmlFor={`${ids}-logos`}
          >
            <Switch
              id={`${ids}-logos`}
              data-testid="privacy-company-logos"
              checked={avatars.companyLogos}
              onCheckedChange={(companyLogos) => save({ companyLogos })}
            />
          </CardRow>
          {lookup ? (
            <CardRow
              label="Where lookups go"
              description={
                avatars.upstream === 'local'
                  ? 'This computer asks Gravatar and sender websites itself, so they see your IP address when mail arrives.'
                  : lookup.description
              }
            >
              <ToggleGroup
                aria-label="Where lookups go"
                data-testid="privacy-upstream"
                variant="segmented"
                size="sm"
                value={[avatars.upstream]}
                onValueChange={(value: string[]) => {
                  const next = value[0];
                  if (next === 'service' || next === 'local') save({ upstream: next });
                }}
              >
                <ToggleGroupItem value="service">{lookup.choice}</ToggleGroupItem>
                <ToggleGroupItem value="local">From this computer</ToggleGroupItem>
              </ToggleGroup>
            </CardRow>
          ) : null}
          {overrides > 0 ? (
            <CardRow
              label="Shown as initials"
              description={`${overrides} ${overrides === 1 ? 'sender or domain' : 'senders and domains'} you chose to show as initials.`}
            >
              <Button
                size="sm"
                variant="outline"
                data-testid="privacy-clear-initials"
                onClick={() => save({ initials: { senders: [], domains: [] } })}
              >
                Show pictures again
              </Button>
            </CardRow>
          ) : null}
        </Card>
      </SettingsSection>
      {needsContacts.length > 0 ? (
        <SettingsSection
          title="Contact photos"
          description="These accounts were linked before CoPhrase asked to read contacts, so their contacts show as initials."
        >
          <Card>
            {needsContacts.map((entry) => (
              <CardRow
                key={entry.mailbox.id}
                data-testid="privacy-reconnect-contacts"
                label={entry.name}
                description={
                  entry.name === entry.mailbox.address ? undefined : entry.mailbox.address
                }
              >
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void allowChanges(entry.mailbox).catch(() =>
                      toast.error('Couldn’t start sign-in. Try again.'),
                    )
                  }
                >
                  Reconnect to show contact photos
                </Button>
              </CardRow>
            ))}
          </Card>
        </SettingsSection>
      ) : null}
    </>
  );
}
