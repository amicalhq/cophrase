// SPDX-License-Identifier: AGPL-3.0-only

// The sender menu on a message header's avatar: "Use initials for this sender" and, for a brand,
// "for this domain". Saved in `privacy.avatars.initials` (synced, so it holds on every device and
// moves with the account), newest first and capped.
import { AVATAR_OVERRIDES_MAX, avatarDomainOf, defaultUserSetting } from '@cophrase/contracts';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
  toast,
} from '@cophrase/ui';
import type { ReactNode } from 'react';
import { userMessage } from '../errors.ts';
import { useUserSetting } from '../settings.ts';

const DEFAULT_PRIVACY = defaultUserSetting('privacy');

/** `list` with `value` added first (capped, oldest dropped) or removed. */
export function toggledOverride(list: readonly string[], value: string, on: boolean): string[] {
  const rest = list.filter((item) => item !== value);
  return on ? [value, ...rest].slice(0, AVATAR_OVERRIDES_MAX) : rest;
}

export function SenderAvatarMenu({
  email,
  name,
  brand,
  children,
}: {
  email: string;
  name: string;
  /** The sender shows (or could show) a company logo: offer "for this domain". */
  brand: boolean;
  children: ReactNode;
}) {
  const { value: privacy, patch } = useUserSetting('privacy', DEFAULT_PRIVACY);
  const address = email.trim().toLowerCase();
  const domain = avatarDomainOf(address);
  const { senders, domains } = privacy.avatars.initials;
  const senderOn = senders.includes(address);
  const domainOn = domains.includes(domain);
  const save = (next: { senders?: string[]; domains?: string[] }) =>
    void patch({
      avatars: { ...privacy.avatars, initials: { senders, domains, ...next } },
    }).catch((error: unknown) => toast.error('Couldn’t save', { description: userMessage(error) }));
  if (!address.includes('@')) return <>{children}</>;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            data-testid="sender-avatar-menu"
            aria-label={`Picture options for ${name || address}`}
            className="shrink-0 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-focus"
          />
        }
      >
        {children}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuCheckboxItem
          data-testid="initials-sender"
          checked={senderOn}
          onCheckedChange={(on) => save({ senders: toggledOverride(senders, address, on) })}
        >
          Use initials for this sender
        </DropdownMenuCheckboxItem>
        {brand || domainOn ? (
          <DropdownMenuCheckboxItem
            data-testid="initials-domain"
            checked={domainOn}
            onCheckedChange={(on) => save({ domains: toggledOverride(domains, domain, on) })}
          >
            Use initials for this domain
          </DropdownMenuCheckboxItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
