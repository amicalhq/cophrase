// SPDX-License-Identifier: AGPL-3.0-only

// Settings → Integrations → Apps: MCP clients (AI agents and other apps) that use CoPhrase's tools.
// On a server with a network MCP endpoint: the address to add, and what extensions show under it
// (`settings.apps`). In the desktop app: the local apps the person approved, and the
// command an MCP client runs. Disconnecting stops an app at once.
import { Button, SkeletonRows, toast } from '@cophrase/ui';
import { IconCopy } from '@tabler/icons-react';
import { EmptyLine, Row, RowDelete, Rows, Section } from '../../ai/parts.tsx';
import {
  desktopMcp,
  revokeLocalMcpClient,
  useLocalMcpClients,
  useMcpCapability,
  type LocalMcpClient,
} from '../../connected-apps/data.ts';
import { Region } from '../../extension/use.tsx';

function lastUse(at: string | null): string {
  return at ? `last used ${new Date(at).toLocaleString()}` : 'not used yet';
}

function CopyLine({ value, testId }: { value: string; testId: string }) {
  return (
    <div className="flex items-center gap-2">
      <code
        className="min-w-0 flex-1 truncate rounded-md bg-hover px-2 py-1 font-mono text-ui"
        data-testid={testId}
      >
        {value}
      </code>
      <Button
        size="sm"
        variant="outline"
        aria-label="Copy"
        onClick={() =>
          void navigator.clipboard
            .writeText(value)
            .then(() => toast.success('Copied'))
            .catch(() => toast.error('Couldn’t copy it'))
        }
      >
        <IconCopy />
      </Button>
    </div>
  );
}

function LocalClientRow({ client }: { client: LocalMcpClient }) {
  return (
    <Row
      data-testid="mcp-local-client"
      data-name={client.name}
      title={client.name}
      meta={
        <span>
          {`approved ${new Date(client.createdAt).toLocaleDateString()} · ${lastUse(client.lastUsedAt)}`}
        </span>
      }
      actions={
        <RowDelete
          testId="mcp-local-client-revoke"
          ariaLabel={`Disconnect ${client.name}`}
          title={`Disconnect ${client.name}?`}
          description="It stops working at once. If it connects again, CoPhrase asks you first."
          confirmLabel="Disconnect"
          onConfirm={() =>
            revokeLocalMcpClient(client.id).then(() => toast.success(`Disconnected ${client.name}`))
          }
        />
      }
    />
  );
}

const ABOUT =
  'Apps that use your mail through MCP: AI assistants and agents can search, read and triage it ' +
  'and write reply drafts. They can never send mail, and their actions show in AI Activity, ' +
  'where you can undo them.';

function ServerApps({ url }: { url: string }) {
  return (
    <Section title="Connected apps" description={ABOUT} data-testid="connected-apps">
      <div className="flex flex-col gap-1">
        <span className="text-ui text-fg-secondary">Add this address to your MCP client.</span>
        <CopyLine value={url} testId="mcp-url" />
      </div>
      <Region name="settings.apps" url={url} />
    </Section>
  );
}

function LocalApps() {
  const local = useLocalMcpClients(true);
  const command = local.data
    ? [local.data.launcher.command, ...local.data.launcher.args]
        .map((part) => (/\s/.test(part) ? `"${part}"` : part))
        .join(' ')
    : null;
  return (
    <Section title="Connected apps" description={ABOUT} data-testid="connected-apps">
      <div className="flex flex-col gap-1">
        <span className="text-ui text-fg-secondary">
          Add this command to your MCP client. CoPhrase asks you the first time it connects, and
          must be open while it works.
        </span>
        {command ? <CopyLine value={command} testId="mcp-command" /> : null}
      </div>
      {local.isPending ? (
        <SkeletonRows count={2} />
      ) : local.isError ? (
        <EmptyLine>Couldn’t load your connected apps.</EmptyLine>
      ) : local.data.clients.length === 0 ? (
        <EmptyLine data-testid="mcp-local-empty">No apps are connected.</EmptyLine>
      ) : (
        <Rows>
          {local.data.clients.map((client) => (
            <LocalClientRow key={client.id} client={client} />
          ))}
        </Rows>
      )}
    </Section>
  );
}

/** Whether Settings lists this page: the server or the desktop app serves MCP clients. */
export function useConnectedAppsAvailable(): boolean {
  const mcp = useMcpCapability();
  return Boolean(mcp && ((mcp.oauth && mcp.url) || (mcp.stdio && desktopMcp())));
}

/** The connected apps section (Settings → Apps). */
export function ConnectedAppsSection() {
  const mcp = useMcpCapability();
  if (mcp?.oauth && mcp.url) return <ServerApps url={mcp.url} />;
  if (mcp?.stdio && desktopMcp()) return <LocalApps />;
  return <EmptyLine>Connected apps aren’t available here.</EmptyLine>;
}

/** Settings → Apps. */
export function AppsPage() {
  return <ConnectedAppsSection />;
}
