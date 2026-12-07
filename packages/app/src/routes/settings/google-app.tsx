// SPDX-License-Identifier: AGPL-3.0-only

// "Use your own Google app": save the OAuth client of a Google Cloud project of your own, link
// Gmail accounts with it, and delete it. Shown by the desktop app's own server only (see
// mail/google-app.ts for when, and which client a sign-in goes through).
import type { ApiClient } from '@cophrase/client';
import { MAIL_COMMANDS, type OAuthClientSummary } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Card,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  ProviderIcon,
  SettingsListRow,
  SettingsSection,
  toast,
} from '@cophrase/ui';
import { IconChevronRight, IconCopy, IconPlus, IconTrash } from '@tabler/icons-react';
import { useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { refusalError, userMessage } from '../../errors.ts';
import { startOAuth } from '../../mail/allow-changes.ts';
import {
  GOOGLE_APPS_QUERY,
  googleClientIdProblem,
  useGoogleApps,
  useMailLinking,
} from '../../mail/google-app.ts';
import { useMailboxes } from '../../mail/hooks.ts';
import { currentSettingsScope } from '../../workspace/scope.tsx';

const CONSOLE_URL = 'https://console.cloud.google.com/';

async function sendCommand(type: string, payload: unknown, api?: ApiClient): Promise<void> {
  const response = await (api ?? currentSettingsScope().api).commands.send({ type, payload });
  if (response.status === 'rejected') throw refusalError(response.error);
}

/** "2 accounts", "1 account". */
function accountCount(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? 'account' : 'accounts'}`;
}

/** What to do in the Google Cloud console before a client can be pasted here. */
function SetupSteps({ scopes, defaultOpen }: { scopes: readonly string[]; defaultOpen: boolean }) {
  const copy = () =>
    navigator.clipboard
      .writeText(scopes.join('\n'))
      .then(() => toast.success('Scopes copied'))
      .catch(() => toast.error('Couldn’t copy. Select the scopes and copy them.'));
  return (
    <Collapsible defaultOpen={defaultOpen} data-testid="google-app-setup">
      <CollapsibleTrigger className="group flex items-center gap-1 text-ui font-medium text-fg">
        <IconChevronRight
          size={14}
          stroke={1.75}
          className="text-fg-tertiary transition-transform group-data-panel-open:rotate-90"
        />
        How to set up your Google Cloud project
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ol className="mt-2 flex list-decimal flex-col gap-2 pl-5 text-ui text-fg-secondary">
          <li>
            In the{' '}
            <a
              href={CONSOLE_URL}
              target="_blank"
              rel="noreferrer"
              className="text-fg underline underline-offset-2"
            >
              Google Cloud console
            </a>
            , create a project or pick one of yours.
          </li>
          <li>
            Under APIs &amp; Services → Library, enable the Gmail API, the Google Calendar API and
            the People API.
          </li>
          <li>
            Under Google Auth Platform, configure the consent screen. While the app is in testing,
            add every Google account you will connect as a test user (Audience).
          </li>
          <li>
            Under Data access, add the scopes CoPhrase requests:
            <ul
              className="mt-1.5 flex flex-col gap-0.5 font-mono text-xs break-all text-fg"
              data-testid="google-app-scopes"
            >
              {scopes.map((scope) => (
                <li key={scope}>{scope}</li>
              ))}
            </ul>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="mt-2"
              onClick={() => void copy()}
            >
              <IconCopy stroke={1.75} />
              Copy scopes
            </Button>
          </li>
          <li>
            Under Clients, create an OAuth client of the type “Desktop app”, then paste its client
            ID and client secret below.
          </li>
        </ol>
        <p className="mt-3 text-ui text-fg-secondary" data-testid="google-app-publish-note">
          Publish the app when it works. While its publishing status is “Testing”, Google expires
          the sign-in after 7 days and the account has to be reconnected.
        </p>
        <p className="mt-1.5 text-ui text-fg-tertiary">
          Until Google has verified the app, its sign-in page warns that the app is unverified. For
          your own accounts you can continue past the warning.
        </p>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Client ID and client secret of a "Desktop app" client; saved, the secret is never shown again. */
function AddAppForm({
  saved,
  api,
  onSaved,
  onCancel,
}: {
  saved: readonly OAuthClientSummary[];
  api: ApiClient | undefined;
  onSaved: () => void;
  onCancel?: (() => void) | undefined;
}) {
  const id = useId();
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => {
      const raw = form.get(name);
      return typeof raw === 'string' ? raw.trim() : '';
    };
    const clientId = text('clientId');
    const clientSecret = text('clientSecret');
    const wrong =
      googleClientIdProblem(clientId, saved) ?? (clientSecret ? null : 'Enter the client secret.');
    setProblem(wrong);
    if (wrong) return;
    setPending(true);
    try {
      await sendCommand(
        MAIL_COMMANDS.createOAuthClient,
        { id: newId('oac'), provider: 'gmail', kind: 'desktop', clientId, clientSecret },
        api,
      );
      toast.success('Google app saved');
      onSaved();
    } catch (cause) {
      setProblem(userMessage(cause));
    } finally {
      setPending(false);
    }
  };
  return (
    <form
      onSubmit={(event) => void submit(event)}
      className="grid gap-3"
      data-testid="google-app-form"
      noValidate
    >
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-client-id`} className="text-xs text-fg-secondary">
          Client ID
        </Label>
        <Input
          id={`${id}-client-id`}
          name="clientId"
          autoComplete="off"
          spellCheck={false}
          placeholder="1234567890-abc.apps.googleusercontent.com"
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-client-secret`} className="text-xs text-fg-secondary">
          Client secret
        </Label>
        <Input
          id={`${id}-client-secret`}
          name="clientSecret"
          type="password"
          autoComplete="off"
          spellCheck={false}
        />
        <p className="text-xs text-fg-tertiary">
          Stored encrypted. It can’t be shown again after you save it.
        </p>
      </div>
      {problem ? (
        <p role="alert" className="text-ui text-destructive" data-testid="google-app-problem">
          {problem}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        {onCancel ? (
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
        <Button type="submit" disabled={pending}>
          {pending ? 'Saving…' : 'Save app'}
        </Button>
      </div>
    </form>
  );
}

/** The saved apps, the form to add one, and the setup steps: the body of the dialog. */
function GoogleApps({ api, onLinked }: { api: ApiClient | undefined; onLinked: () => void }) {
  const queryClient = useQueryClient();
  const { data, isPending, isError } = useGoogleApps(true, api);
  const { entries } = useMailboxes();
  const [adding, setAdding] = useState(false);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<OAuthClientSummary | undefined>();
  const refresh = () => queryClient.invalidateQueries({ queryKey: [GOOGLE_APPS_QUERY] });

  if (isError) {
    return (
      <p className="text-ui text-fg-secondary" data-testid="google-app-error">
        Couldn’t read your Google apps. Close this and try again.
      </p>
    );
  }
  if (isPending) return <p className="text-ui text-fg-tertiary">Loading…</p>;
  const { apps, scopes } = data;
  const addresses = (app: OAuthClientSummary) =>
    entries
      .filter((entry) => (app.mailboxIds as readonly string[]).includes(entry.mailbox.id))
      .map((entry) => entry.mailbox.address);

  const connect = async (app: OAuthClientSummary) => {
    setConnecting(app.id);
    try {
      const result = await startOAuth('gmail', api, undefined, app.id);
      if (result === 'done') {
        toast.success('Account added', { description: 'Mail appears as it syncs.' });
      }
      await refresh();
      if (result !== 'redirected') onLinked();
    } catch (cause) {
      toast.error('Couldn’t connect to Google', { description: userMessage(cause) });
    } finally {
      setConnecting(null);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {apps.length > 0 ? (
        <Card data-testid="google-app-list">
          {apps.map((app) => {
            const linked = addresses(app);
            return (
              <SettingsListRow
                key={app.id}
                data-testid="google-app"
                data-client={app.id}
                leading={<ProviderIcon provider="gmail" className="size-7" />}
                title={
                  <span className="truncate font-mono text-xs" title={app.clientId}>
                    {app.clientId}
                  </span>
                }
                meta={linked.length > 0 ? linked.join(', ') : 'No accounts connected yet'}
              >
                <Button
                  size="sm"
                  disabled={connecting !== null}
                  onClick={() => void connect(app)}
                  data-testid="google-app-connect"
                >
                  {connecting === app.id ? 'Opening sign-in…' : 'Connect Gmail'}
                </Button>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`Delete ${app.clientId}`}
                  onClick={() => setDeleting(app)}
                >
                  <IconTrash stroke={1.75} />
                </Button>
              </SettingsListRow>
            );
          })}
        </Card>
      ) : null}
      {apps.length === 0 || adding ? (
        <>
          <SetupSteps scopes={scopes} defaultOpen={apps.length === 0} />
          <AddAppForm
            saved={apps}
            api={api}
            onSaved={() => {
              setAdding(false);
              void refresh();
            }}
            onCancel={apps.length > 0 ? () => setAdding(false) : undefined}
          />
        </>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="self-start"
          onClick={() => setAdding(true)}
        >
          <IconPlus stroke={1.75} />
          Add another app
        </Button>
      )}
      <DeleteAppDialog
        app={deleting}
        addresses={deleting ? addresses(deleting) : []}
        api={api}
        onOpenChange={(open) => {
          if (!open) setDeleting(undefined);
        }}
        onDeleted={() => void refresh()}
      />
    </div>
  );
}

function DeleteAppDialog({
  app,
  addresses,
  api,
  onOpenChange,
  onDeleted,
}: {
  app: OAuthClientSummary | undefined;
  addresses: readonly string[];
  api: ApiClient | undefined;
  onOpenChange: (open: boolean) => void;
  onDeleted: () => void;
}) {
  const [pending, setPending] = useState(false);
  const remove = async () => {
    if (!app) return;
    setPending(true);
    try {
      await sendCommand(MAIL_COMMANDS.deleteOAuthClient, { id: app.id }, api);
      toast.success('Google app deleted');
      onDeleted();
      onOpenChange(false);
    } catch (cause) {
      toast.error('Couldn’t delete the app', { description: userMessage(cause) });
    } finally {
      setPending(false);
    }
  };
  return (
    <AlertDialog open={app !== undefined} onOpenChange={onOpenChange}>
      <AlertDialogContent data-testid="google-app-delete-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>Delete this Google app?</AlertDialogTitle>
          <AlertDialogDescription>
            {addresses.length > 0
              ? `${accountCount(addresses.length)} connected with it (${addresses.join(', ')}) will stop syncing until you reconnect ${addresses.length === 1 ? 'it' : 'them'}.`
              : 'No accounts are connected with it. Accounts connected with it later would need reconnecting.'}{' '}
            Nothing changes in your Google Cloud project.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={pending} onClick={() => void remove()}>
            {pending ? 'Deleting…' : 'Delete app'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** The dialog: opened by "Continue with Google" without a built-in client, and from Settings. */
export function GoogleAppDialog({
  open,
  onOpenChange,
  api,
  onLinked,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The workspace the apps and the linked account belong to; default the settings page's. */
  api?: ApiClient | undefined;
  /** A sign-in finished or went on in the system browser. The dialog closes itself. */
  onLinked?: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-11/12 overflow-y-auto sm:max-w-lg"
        data-testid="google-app-dialog"
      >
        <DialogHeader>
          <DialogTitle>Use your own Google app</DialogTitle>
          <DialogDescription>
            Connect Gmail through an OAuth client from a Google Cloud project of your own.
          </DialogDescription>
        </DialogHeader>
        {open ? (
          <GoogleApps
            api={api}
            onLinked={() => {
              onOpenChange(false);
              onLinked?.();
            }}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Settings → Accounts: the way into the dialog. Without a built-in Google client it is a section
 * of its own (Gmail connects no other way); with one it sits under "Advanced". Nothing where own
 * apps are not offered.
 */
export function GoogleAppSection() {
  const linking = useMailLinking();
  const { data } = useGoogleApps(linking.ownClients);
  const [open, setOpen] = useState(false);
  if (!linking.ownClients) return null;
  const apps = data?.apps ?? [];
  const accounts = apps.reduce((count, app) => count + app.mailboxIds.length, 0);
  const row = (
    <Card>
      <SettingsListRow
        data-testid="google-app-row"
        leading={<ProviderIcon provider="gmail" className="size-7" />}
        title="Use your own Google app"
        meta={
          apps.length > 0
            ? `${apps.length.toLocaleString()} ${apps.length === 1 ? 'app' : 'apps'} saved · ${accountCount(accounts)}`
            : 'Connect Gmail through an OAuth client from your own Google Cloud project.'
        }
      >
        <Button
          size="sm"
          variant="outline"
          onClick={() => setOpen(true)}
          data-testid="google-app-manage"
        >
          {apps.length > 0 ? 'Manage' : 'Set up'}
        </Button>
      </SettingsListRow>
    </Card>
  );
  return (
    <>
      {linking.builtInGoogle ? (
        <Collapsible data-testid="accounts-advanced" className="mt-3">
          <CollapsibleTrigger className="group flex items-center gap-1 text-sm leading-7 font-medium text-fg">
            <IconChevronRight
              size={14}
              stroke={1.75}
              className="text-fg-tertiary transition-transform group-data-panel-open:rotate-90"
            />
            Advanced
          </CollapsibleTrigger>
          <CollapsibleContent className="pt-2.5">{row}</CollapsibleContent>
        </Collapsible>
      ) : (
        <SettingsSection
          title="Your Google app"
          description="Gmail connects through a Google Cloud project of your own."
          data-testid="accounts-google-app"
        >
          {row}
        </SettingsSection>
      )}
      <GoogleAppDialog open={open} onOpenChange={setOpen} />
    </>
  );
}
