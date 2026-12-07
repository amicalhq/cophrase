// SPDX-License-Identifier: AGPL-3.0-only

// Automatic replies, in the details of each account the user owns: on or off, subject (Gmail), message, optional
// start and end, and "only people in my contacts". The provider holds the state: the screen reads
// it when it opens and after a save (`GET /v1/mail/mailboxes/:id/auto-reply`,
// `mail.auto_reply.set`). An account whose grant lacks the scope shows the reconnect path; IMAP
// accounts have no automatic replies here.
import {
  AUTO_REPLY_MESSAGE_MAX,
  AUTO_REPLY_SUBJECT_MAX,
  AutoReplyResponse,
  MAIL_COMMANDS,
  type AutoReply,
} from '@cophrase/contracts';
import {
  Button,
  Card,
  CardRow,
  Input,
  Label,
  SettingsSection,
  SkeletonRows,
  Switch,
  Textarea,
  toast,
} from '@cophrase/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { useSession } from '../../data.ts';
import { reasonOf, userMessage } from '../../errors.ts';
import { allowChanges } from '../../mail/allow-changes.ts';
import type { MailboxEntry } from '../../mail/hooks.ts';
import { settingsApi } from '../../workspace/scope.tsx';
import { runCommand } from './identities-data.ts';

/** `YYYY-MM-DDTHH:mm` in the device's zone, for a `datetime-local` input. */
export function toLocalInput(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

/** A `datetime-local` value (device zone) as an ISO instant; null when empty. */
export function fromLocalInput(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function reconnectable(error: unknown): boolean {
  const reason = reasonOf(error);
  return reason === 'not_granted' || reason === 'reconnect_required';
}

/**
 * The account's automatic replies, in its details dialog (Settings → Accounts → the account). Only
 * for the account's owner; IMAP accounts say it isn't available here.
 */
export function AccountAutoReplies({ entry }: { entry: MailboxEntry }) {
  const selfId = useSession().data?.user.id;
  const { mailbox } = entry;
  const owner =
    mailbox.ownerUserId === undefined || (selfId !== undefined && mailbox.ownerUserId === selfId);
  if (!owner || mailbox.status === 'removing') return null;
  return (
    <SettingsSection
      title="Automatic replies"
      description={`Replies ${
        mailbox.provider === 'gmail'
          ? 'Google'
          : mailbox.provider === 'microsoft'
            ? 'Outlook'
            : 'your provider'
      } sends while you’re away.`}
      data-testid="account-auto-replies"
    >
      <AccountAutoReply entry={entry} />
    </SettingsSection>
  );
}

function ReconnectRow({ entry }: { entry: MailboxEntry }) {
  return (
    <Card>
      <CardRow
        data-testid="auto-reply-reconnect"
        label="Automatic replies need permission"
        description="Reconnect the account and allow CoPhrase to manage its mail settings."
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
          Reconnect
        </Button>
      </CardRow>
    </Card>
  );
}

function AccountAutoReply({ entry }: { entry: MailboxEntry }) {
  const { mailbox } = entry;
  const unavailable = mailbox.provider === 'imap';
  const granted = mailbox.capabilities.autoReplies === true;
  const query = useQuery({
    queryKey: ['auto-reply', mailbox.id],
    queryFn: () =>
      settingsApi().request(
        AutoReplyResponse,
        'GET',
        `/v1/mail/mailboxes/${mailbox.id}/auto-reply`,
      ),
    enabled: !unavailable && granted,
    retry: false,
    staleTime: 0,
  });
  if (unavailable) {
    return (
      <Card>
        <CardRow
          data-testid="auto-reply-unavailable"
          label="Not available for this account"
          description="Set automatic replies with your mail provider."
        />
      </Card>
    );
  }
  if (!granted || (query.error && reconnectable(query.error))) {
    return <ReconnectRow entry={entry} />;
  }
  if (query.error) {
    return (
      <Card>
        <CardRow label="Couldn’t load automatic replies" description={userMessage(query.error)}>
          <Button size="sm" variant="outline" onClick={() => void query.refetch()}>
            Try again
          </Button>
        </CardRow>
      </Card>
    );
  }
  if (!query.data) {
    return (
      <Card>
        <SkeletonRows count={3} className="py-2" />
      </Card>
    );
  }
  return <AutoReplyForm entry={entry} current={query.data} />;
}

function AutoReplyForm({ entry, current }: { entry: MailboxEntry; current: AutoReplyResponse }) {
  const ids = useId();
  const queryClient = useQueryClient();
  const { supports } = current;
  const [draft, setDraft] = useState<AutoReply>(current.autoReply);
  const [start, setStart] = useState(toLocalInput(current.autoReply.startAt));
  const [end, setEnd] = useState(toLocalInput(current.autoReply.endAt));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsReconnect, setNeedsReconnect] = useState(false);

  // The provider's state, when it changes (a save, or a re-read after reopening).
  useEffect(() => {
    setDraft(current.autoReply);
    setStart(toLocalInput(current.autoReply.startAt));
    setEnd(toLocalInput(current.autoReply.endAt));
  }, [current]);

  if (needsReconnect) return <ReconnectRow entry={entry} />;

  const startAt = fromLocalInput(start);
  const endAt = fromLocalInput(end);
  const scheduleError =
    startAt && endAt && Date.parse(endAt) <= Date.parse(startAt)
      ? 'The end must be after the start.'
      : !supports.openSchedule && (startAt === null) !== (endAt === null)
        ? 'This account needs both a start and an end, or neither.'
        : null;

  const submit = async (event: { preventDefault(): void }) => {
    event.preventDefault();
    if (scheduleError) return;
    setPending(true);
    setError(null);
    try {
      const saved = await runCommand<AutoReplyResponse>(MAIL_COMMANDS.setAutoReply, {
        mailboxId: entry.mailbox.id,
        autoReply: {
          ...draft,
          subject: supports.subject ? draft.subject?.trim() || null : null,
          contactsOnly: supports.contactsOnly ? draft.contactsOnly : false,
          startAt,
          endAt,
        },
      });
      queryClient.setQueryData(['auto-reply', entry.mailbox.id], saved);
      void queryClient.invalidateQueries({ queryKey: ['auto-reply', entry.mailbox.id] });
      toast.success(
        saved.autoReply.enabled ? 'Automatic replies are on' : 'Automatic replies are off',
      );
    } catch (caught) {
      if (reconnectable(caught)) setNeedsReconnect(true);
      else setError(userMessage(caught));
    } finally {
      setPending(false);
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} data-testid="auto-reply-form">
      <Card>
        <CardRow
          htmlFor={`${ids}-enabled`}
          label="Automatic replies"
          description={draft.enabled ? 'On' : 'Off'}
        >
          <Switch
            id={`${ids}-enabled`}
            data-testid="auto-reply-enabled"
            checked={draft.enabled}
            onCheckedChange={(enabled) => setDraft({ ...draft, enabled })}
          />
        </CardRow>
        <div className="grid gap-4 px-(--card-spacing) py-4">
          {supports.subject ? (
            <div className="grid gap-1.5">
              <Label htmlFor={`${ids}-subject`} className="text-xs text-fg-secondary">
                Subject
              </Label>
              <Input
                id={`${ids}-subject`}
                data-testid="auto-reply-subject"
                maxLength={AUTO_REPLY_SUBJECT_MAX}
                value={draft.subject ?? ''}
                onChange={(event) => setDraft({ ...draft, subject: event.currentTarget.value })}
              />
            </div>
          ) : null}
          <div className="grid gap-1.5">
            <Label htmlFor={`${ids}-message`} className="text-xs text-fg-secondary">
              Message
            </Label>
            <Textarea
              id={`${ids}-message`}
              data-testid="auto-reply-message"
              rows={5}
              maxLength={AUTO_REPLY_MESSAGE_MAX}
              required={draft.enabled}
              value={draft.message}
              onChange={(event) => setDraft({ ...draft, message: event.currentTarget.value })}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor={`${ids}-start`} className="text-xs text-fg-secondary">
                Start (optional)
              </Label>
              <Input
                id={`${ids}-start`}
                data-testid="auto-reply-start"
                type="datetime-local"
                value={start}
                onChange={(event) => setStart(event.currentTarget.value)}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={`${ids}-end`} className="text-xs text-fg-secondary">
                End (optional)
              </Label>
              <Input
                id={`${ids}-end`}
                data-testid="auto-reply-end"
                type="datetime-local"
                value={end}
                onChange={(event) => setEnd(event.currentTarget.value)}
              />
            </div>
          </div>
          {scheduleError ? (
            <p role="alert" className="text-xs text-destructive">
              {scheduleError}
            </p>
          ) : null}
        </div>
        {supports.contactsOnly ? (
          <CardRow
            htmlFor={`${ids}-contacts`}
            label="Only people in my contacts"
            description={
              entry.mailbox.provider === 'microsoft'
                ? 'People outside your organization get a reply only when they are in your contacts.'
                : 'Others get no automatic reply.'
            }
          >
            <Switch
              id={`${ids}-contacts`}
              data-testid="auto-reply-contacts-only"
              checked={draft.contactsOnly}
              onCheckedChange={(contactsOnly) => setDraft({ ...draft, contactsOnly })}
            />
          </CardRow>
        ) : null}
        <div className="flex items-center justify-end gap-3 px-(--card-spacing) py-3">
          {error ? (
            <p role="alert" className="me-auto text-xs text-destructive">
              {error}
            </p>
          ) : null}
          <Button type="submit" size="sm" disabled={pending || scheduleError !== null}>
            {pending ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </Card>
    </form>
  );
}
