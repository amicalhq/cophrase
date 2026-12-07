// SPDX-License-Identifier: AGPL-3.0-only

// Identities: per mailbox, the addresses it can send from, which one new mail uses, and each
// one's default signature. Gmail aliases come from Gmail's "Send mail as" settings (verified
// ones only, refreshed daily); Outlook sends from its primary address; IMAP mailboxes add their
// own identities (address, name, reply-to), which the SMTP server accepts or refuses at the
// first send.
import {
  COMPOSE_COMMANDS,
  MAIL_COMMANDS,
  type SendAsAlias,
  type Signature,
} from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import {
  Badge,
  Button,
  Card,
  CardRow,
  Input,
  MailboxDot,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SettingsEmpty,
  SettingsListRow,
  SettingsSection,
  SkeletonRows,
  toast,
} from '@cophrase/ui';
import { IconPlus } from '@tabler/icons-react';
import { useId, useState } from 'react';
import { useMailboxes, type MailboxEntry } from '../../mail/hooks.ts';
import { runCommand, useAliases, useSignatures } from './identities-data.ts';
import { RowActions, useInlineEditor } from './signatures-ui.tsx';
import { userMessage } from '../../errors.ts';

const NONE = 'none';

const failed = (what: string) => (error: unknown) =>
  toast.error(what, { description: userMessage(error) });

function aliasLabel(alias: SendAsAlias): string {
  return alias.displayName ? `${alias.displayName} <${alias.address}>` : alias.address;
}

function IdentityForm({
  mailboxId,
  alias,
  onDone,
}: {
  mailboxId: MailboxEntry['mailbox']['id'];
  alias: SendAsAlias | null;
  onDone: () => void;
}) {
  const ids = useId();
  const [address, setAddress] = useState(alias?.address ?? '');
  const [displayName, setDisplayName] = useState(alias?.displayName ?? '');
  const [replyTo, setReplyTo] = useState(alias?.replyTo ?? '');
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    try {
      if (alias) {
        await runCommand(COMPOSE_COMMANDS.updateAlias, {
          id: alias.id,
          displayName: displayName.trim() || null,
          replyTo: replyTo.trim() || null,
        });
      } else {
        await runCommand(COMPOSE_COMMANDS.createAlias, {
          id: newId('sas'),
          mailboxId,
          address: address.trim(),
          displayName: displayName.trim() || null,
          replyTo: replyTo.trim() || null,
        });
      }
      onDone();
    } catch (error) {
      failed('Couldn’t save the identity')(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      data-testid="identity-form"
      data-slot="card-row"
      className="grid gap-3 px-(--card-spacing) py-4 not-last:border-b not-last:border-border sm:grid-cols-3"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="flex flex-col gap-1">
        <label htmlFor={`${ids}-address`} className="text-xs font-medium text-fg-secondary">
          Address
        </label>
        <Input
          id={`${ids}-address`}
          data-testid="identity-address"
          type="email"
          value={address}
          disabled={alias !== null}
          onChange={(event) => setAddress(event.target.value)}
          required
          // The form opens on a click; its first editable field takes focus.
          autoFocus={alias === null}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${ids}-name`} className="text-xs font-medium text-fg-secondary">
          Name
        </label>
        <Input
          id={`${ids}-name`}
          data-testid="identity-name"
          value={displayName}
          maxLength={200}
          onChange={(event) => setDisplayName(event.target.value)}
          autoFocus={alias !== null}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${ids}-reply`} className="text-xs font-medium text-fg-secondary">
          Reply-to
        </label>
        <Input
          id={`${ids}-reply`}
          data-testid="identity-reply-to"
          type="email"
          value={replyTo}
          placeholder="Optional"
          onChange={(event) => setReplyTo(event.target.value)}
        />
      </div>
      <div className="flex justify-end gap-2 sm:col-span-3">
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={busy} data-testid="identity-save">
          Save
        </Button>
      </div>
    </form>
  );
}

function AliasRow({
  alias,
  signatures,
  onEdit,
}: {
  alias: SendAsAlias;
  signatures: Signature[];
  onEdit: () => void;
}) {
  const ids = useId();
  const own = alias.source === 'user';
  return (
    <SettingsListRow
      data-testid="identity-row"
      data-alias={alias.id}
      className="flex-wrap sm:flex-nowrap"
      title={
        <>
          <span className="truncate">{alias.address}</span>
          {alias.isPrimary ? <Badge variant="secondary">Primary</Badge> : null}
          {own ? <Badge variant="outline">Added here</Badge> : null}
          {!alias.verified ? (
            <Badge variant="outline">{own ? 'Not used yet' : 'No longer at the provider'}</Badge>
          ) : null}
        </>
      }
      meta={`${alias.displayName ?? 'No name'}${alias.replyTo ? ` · replies to ${alias.replyTo}` : ''}`}
    >
      <label htmlFor={`${ids}-signature`} className="sr-only">
        Signature for {alias.address}
      </label>
      <Select
        items={{
          [NONE]: 'No signature',
          ...Object.fromEntries(signatures.map((signature) => [signature.id, signature.name])),
        }}
        value={alias.defaultSignatureId ?? NONE}
        onValueChange={(value) => {
          if (typeof value !== 'string') return;
          void runCommand(COMPOSE_COMMANDS.updateAlias, {
            id: alias.id,
            defaultSignatureId: value === NONE ? null : value,
          }).catch(failed('Couldn’t set the signature'));
        }}
      >
        <SelectTrigger
          id={`${ids}-signature`}
          size="sm"
          className="w-36"
          aria-label={`Signature for ${alias.address}`}
          data-testid="identity-signature"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>No signature</SelectItem>
          {signatures.map((signature) => (
            <SelectItem key={signature.id} value={signature.id}>
              {signature.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {own ? (
        <RowActions
          name={alias.address}
          editTarget={alias.id}
          onEdit={onEdit}
          removeLabel="Remove…"
          remove={{
            title: `Remove ${alias.address}?`,
            description: 'Drafts that send from it switch to the mailbox’s own address.',
            confirmLabel: 'Remove identity',
            onConfirm: () =>
              runCommand(COMPOSE_COMMANDS.deleteAlias, { id: alias.id }).catch((error: unknown) => {
                failed('Couldn’t remove the identity')(error);
                throw error;
              }),
          }}
        />
      ) : null}
    </SettingsListRow>
  );
}

const PROVIDER_NOTES = {
  gmail: 'Manage addresses in Gmail under “Send mail as”. Verified ones appear within a day.',
  microsoft: 'Outlook accounts send from their primary address.',
  imap: 'Add the addresses your mail server lets you send as.',
} as const;

function MailboxIdentities({
  entry,
  aliases,
  signatures,
}: {
  entry: MailboxEntry;
  aliases: SendAsAlias[];
  signatures: Signature[];
}) {
  const ids = useId();
  const { mailbox } = entry;
  const { editing, open, close } = useInlineEditor<string>();
  /** The "Add identity" key, unique per mailbox (focus returns to its button). */
  const newKey = `new-${mailbox.id}`;
  const sorted = [...aliases].sort(
    (a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.address.localeCompare(b.address),
  );
  const current = entry.preference?.defaultSendAsAliasId ?? NONE;
  /**
   * Addresses new mail can default to besides the primary one: verified provider aliases and
   * the user's own identities (verified once the SMTP server accepts their first send).
   */
  const choices = sorted.filter(
    (alias) => !alias.isPrimary && (alias.verified || alias.source === 'user'),
  );
  const fromItems: Record<string, string> = {
    [NONE]: `${mailbox.address} (primary)`,
    ...Object.fromEntries(choices.map((alias) => [alias.id, aliasLabel(alias)])),
  };
  const fromValue = choices.some((alias) => alias.id === current) ? current : NONE;

  return (
    <SettingsSection
      data-testid="identity-mailbox"
      data-mailbox={mailbox.id}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <MailboxDot color={entry.color} />
          <span className="truncate">{entry.name}</span>
        </span>
      }
      description={PROVIDER_NOTES[mailbox.provider]}
      action={
        mailbox.provider === 'imap' ? (
          <Button
            size="sm"
            variant="outline"
            data-testid="identity-new"
            data-edit-target={newKey}
            disabled={editing === newKey}
            onClick={() => open(newKey)}
          >
            <IconPlus aria-hidden />
            Add identity
          </Button>
        ) : undefined
      }
    >
      <Card>
        <CardRow
          label="Send new mail from"
          description="The address a new message starts with."
          htmlFor={`${ids}-from`}
        >
          <Select
            items={fromItems}
            value={fromValue}
            onValueChange={(value) => {
              if (typeof value !== 'string') return;
              void runCommand(MAIL_COMMANDS.updatePreference, {
                mailboxId: mailbox.id,
                defaultSendAsAliasId: value === NONE ? null : value,
              }).catch(failed('Couldn’t save'));
            }}
          >
            <SelectTrigger
              id={`${ids}-from`}
              size="sm"
              className="w-64 max-w-full min-w-0"
              aria-label={`Send new mail from, ${mailbox.address}`}
              title={fromItems[fromValue]}
              data-testid="identity-default"
            >
              <SelectValue className="min-w-0">
                {(value: string) => <span className="truncate">{fromItems[value]}</span>}
              </SelectValue>
            </SelectTrigger>
            <SelectContent className="w-auto max-w-(--available-width) min-w-(--anchor-width)">
              <SelectItem value={NONE}>{mailbox.address} (primary)</SelectItem>
              {choices.map((alias) => (
                <SelectItem key={alias.id} value={alias.id}>
                  {aliasLabel(alias)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </CardRow>
        {editing === newKey ? (
          <IdentityForm mailboxId={mailbox.id} alias={null} onDone={close} />
        ) : null}
        {sorted.length === 0 ? (
          <SettingsEmpty>
            The addresses of this account show here after its next refresh.
          </SettingsEmpty>
        ) : (
          sorted.map((alias) =>
            editing === alias.id ? (
              <IdentityForm key={alias.id} mailboxId={mailbox.id} alias={alias} onDone={close} />
            ) : (
              <AliasRow
                key={alias.id}
                alias={alias}
                signatures={signatures}
                onEdit={() => open(alias.id)}
              />
            ),
          )
        )}
      </Card>
    </SettingsSection>
  );
}

export function IdentitiesSettingsPage() {
  const { entries, ready } = useMailboxes();
  const { aliases } = useAliases();
  const { signatures } = useSignatures();
  const sortedSignatures = [...signatures].sort((a, b) => a.name.localeCompare(b.name));
  const active = entries.filter((entry) => entry.mailbox.status !== 'removing');

  if (!ready) {
    return (
      <Card>
        <SkeletonRows count={3} className="py-2" />
      </Card>
    );
  }
  if (active.length === 0) {
    return (
      <Card>
        <SettingsEmpty>Add an account to choose the addresses you send from.</SettingsEmpty>
      </Card>
    );
  }
  return (
    <>
      {active.map((entry) => (
        <MailboxIdentities
          key={entry.mailbox.id}
          entry={entry}
          aliases={aliases.filter((alias) => alias.mailboxId === entry.mailbox.id)}
          signatures={sortedSignatures}
        />
      ))}
    </>
  );
}
