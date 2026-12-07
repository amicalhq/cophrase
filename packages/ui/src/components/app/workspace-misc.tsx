// SPDX-License-Identifier: AGPL-3.0-only

// Smaller workspace pieces: a label's AI definitions per workspace (in the label editor), the
// outbox item for a message that can't be sent any more, and the toast when you are removed
// from a workspace.
import { IconAlertTriangle, IconSend } from '@tabler/icons-react';
import * as React from 'react';
import { toast } from 'sonner';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/button.tsx';
import { Textarea } from '../ui/textarea.tsx';
import type { TrayEntry } from './tray.tsx';
import { WorkspaceIcon, type WorkspaceSummary } from './workspaces.tsx';

// ---- Label AI definitions ---------------------------------------------------------------------

export interface LabelAiDefinition {
  workspace: WorkspaceSummary;
  /** The prompt that decides which mail gets the label there; empty when it has none. */
  definition: string;
  /** You can't edit it there (not an admin, or the workspace is blocked). */
  readOnly?: boolean | undefined;
}

/**
 * The AI definition of a label in each workspace that has it. One field when they agree and you
 * can edit all of them; otherwise one per workspace, each under its workspace. The layout is
 * chosen when it mounts and kept while you edit (key it by the label to choose again).
 */
export function LabelAiDefinitions({
  definitions,
  onChange,
  className,
  ...props
}: Omit<React.ComponentProps<'div'>, 'onChange'> & {
  definitions: LabelAiDefinition[];
  /**
   * A definition changed. `null` (the single field) means every workspace listed, all of which
   * are editable; read-only workspaces are never written that way.
   */
  onChange: (workspaceId: string | null, definition: string) => void;
}) {
  const [shared] = React.useState(
    () =>
      definitions.length <= 1 ||
      (definitions.every((d) => d.definition === definitions[0]!.definition) &&
        !definitions.some((d) => d.readOnly)),
  );
  const id = React.useId();
  if (shared) {
    const first = definitions[0];
    return (
      <div className={cn('grid gap-1.5', className)} data-testid="label-ai-definitions" {...props}>
        <label htmlFor={id} className="text-ui font-medium text-fg">
          AI definition
        </label>
        <Textarea
          id={id}
          value={first?.definition ?? ''}
          readOnly={definitions.some((d) => d.readOnly)}
          placeholder="Mail that…"
          onChange={(event) => onChange(null, event.target.value)}
        />
        {definitions.length > 1 ? (
          <p className="text-xs text-fg-tertiary">Used in all {definitions.length} workspaces.</p>
        ) : null}
      </div>
    );
  }
  return (
    <div className={cn('grid gap-3', className)} data-testid="label-ai-definitions" {...props}>
      <div className="flex flex-col gap-0.5">
        <p className="text-ui font-medium text-fg">AI definition</p>
        <p className="text-xs text-fg-tertiary">
          Each workspace decides with its own definition and its own AI.
        </p>
      </div>
      {definitions.map(({ workspace, definition, readOnly }) => (
        <div
          key={workspace.id}
          className="grid gap-1.5"
          data-testid="label-ai-definition"
          data-workspace={workspace.id}
        >
          <label
            htmlFor={`${id}-${workspace.id}`}
            className="flex items-center gap-2 text-xs font-medium text-fg-secondary"
          >
            <WorkspaceIcon workspace={workspace} />
            {workspace.name}
          </label>
          <Textarea
            id={`${id}-${workspace.id}`}
            value={definition}
            readOnly={readOnly}
            placeholder="No definition: AI doesn't apply it here"
            onChange={(event) => onChange(workspace.id, event.target.value)}
          />
        </div>
      ))}
    </div>
  );
}

// ---- Outbox ---------------------------------------------------------------------------------

/**
 * The tray entry of a queued message that can't be sent (you left the workspace, or it is
 * blocked): it stays visible with a warning dot, and its close button discards it.
 */
export function outboxFailedTrayEntry({
  id,
  subject,
  onOpen,
  onDiscard,
}: {
  id: string;
  subject: string;
  onOpen: () => void;
  onDiscard: () => void;
}): TrayEntry {
  return {
    id,
    icon: <IconSend stroke={1.75} />,
    label: subject || '(no subject)',
    alert: "Couldn't be sent",
    onOpen,
    onClose: onDiscard,
    closeLabel: `Discard ${subject || 'message'}`,
    keyboardClose: false,
    testId: 'outbox-failed',
  };
}

/** What the failed outbox item opens: why it can't be sent, and Discard. */
export function OutboxFailedNotice({
  subject,
  reason,
  onDiscard,
  onCopy,
  className,
  ...props
}: Omit<React.ComponentProps<'div'>, 'children'> & {
  subject: string;
  /** In plain words, e.g. "You no longer have access to Acme." */
  reason: React.ReactNode;
  onDiscard: () => void;
  /** Keeps the text: copies it to a new draft in a mailbox you still have. */
  onCopy?: (() => void) | undefined;
}) {
  return (
    <div
      role="alert"
      data-slot="outbox-failed"
      className={cn('flex flex-col gap-3 p-3 text-ui', className)}
      {...props}
    >
      <div className="flex items-start gap-2">
        <IconAlertTriangle
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-warning-text"
          stroke={1.75}
        />
        <div className="flex min-w-0 flex-col gap-0.5">
          <p className="font-medium text-fg">“{subject || '(no subject)'}” couldn't be sent</p>
          <p className="text-fg-tertiary">{reason}</p>
        </div>
      </div>
      <div className="flex justify-end gap-2">
        {onCopy ? (
          <Button size="sm" variant="outline" onClick={onCopy}>
            Copy to a new draft
          </Button>
        ) : null}
        <Button size="sm" variant="destructive" onClick={onDiscard} data-testid="outbox-discard">
          Discard
        </Button>
      </div>
    </div>
  );
}

// ---- A workspace lost ---------------------------------------------------------------------------

/** The toast text when a workspace leaves your workspaces. */
export function workspaceLostMessage(workspaceName: string): {
  title: string;
  description: string;
} {
  return {
    title: `You no longer have access to ${workspaceName}`,
    description: 'Its mailboxes are gone from your sidebar. Your other workspaces are unchanged.',
  };
}

/** Shows the "workspace lost" toast (bottom left, with the app's Toaster). */
export function notifyWorkspaceLost(workspaceName: string): void {
  const { title, description } = workspaceLostMessage(workspaceName);
  toast(title, { description, id: `workspace-removed:${workspaceName}` });
}
