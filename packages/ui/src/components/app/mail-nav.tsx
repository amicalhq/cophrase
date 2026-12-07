// SPDX-License-Identifier: AGPL-3.0-only

import { IconChevronRight, IconCopy, IconFolder, IconTag, IconUsers } from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible.tsx';
import {
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
} from '../ui/sidebar.tsx';

/** A mailbox's color as a small dot. `null` falls back to a neutral token. */
export function MailboxDot({
  color,
  className,
  ...props
}: { color: string | null | undefined } & Omit<React.ComponentProps<'span'>, 'color'>) {
  return (
    <span
      aria-hidden
      data-slot="mailbox-dot"
      className={cn(
        'inline-block size-2 shrink-0 rounded-full',
        !color && 'bg-fg-faint',
        className,
      )}
      style={color ? { backgroundColor: color } : undefined}
      {...props}
    />
  );
}

export interface LabelNavNode {
  id: string;
  name: string;
  /** Folders (exclusive) or labels (many per message). */
  kind: 'folder' | 'label';
  unread?: number;
  active?: boolean;
  render?: React.ReactElement;
  children: LabelNavNode[];
}

export interface MailboxNavEntry {
  id: string;
  name: string;
  /** Shown as the item's tooltip and accessible description. */
  address: string;
  color: string | null;
  unread?: number;
  active?: boolean;
  /** Opens the mailbox's inbox. */
  render?: React.ReactElement;
  labels: LabelNavNode[];
  /** Note shown in place of the count, e.g. "Syncing". */
  status?: string;
  /** A people icon after the name, with `label` as its accessible name. */
  mark?: { label: string } | undefined;
  /**
   * A second copy of an account shown elsewhere, e.g. "Also connected in Personal": a small
   * icon after the name, with the note in the row's tooltip and accessible name.
   */
  note?: string | undefined;
}

export interface MailboxNavProps {
  mailboxes: MailboxNavEntry[];
  /** Expanded mailbox ids (their labels and folders are shown). */
  expanded: ReadonlySet<string>;
  onExpandedChange: (id: string, open: boolean) => void;
}

function count(n: number | undefined): React.ReactNode {
  if (!n) return undefined;
  return n > 9999 ? '9,999+' : n.toLocaleString();
}

function flatten(nodes: LabelNavNode[], depth = 0): { node: LabelNavNode; depth: number }[] {
  return nodes.flatMap((node) => [{ node, depth }, ...flatten(node.children, depth + 1)]);
}

/** Labels and folders as one flat list, nested by indentation (valid list markup). */
function LabelItems({ nodes }: { nodes: LabelNavNode[] }) {
  return (
    <>
      {flatten(nodes).map(({ node, depth }) => {
        const Icon = node.kind === 'folder' ? IconFolder : IconTag;
        return (
          <SidebarMenuSubItem key={node.id}>
            <SidebarMenuSubButton
              isActive={node.active}
              className="gap-2 pe-8 text-fg-secondary data-active:bg-selected data-active:font-medium data-active:text-fg"
              style={depth > 0 ? { paddingInlineStart: `${0.5 + depth * 0.875}rem` } : undefined}
              {...(node.render ? { render: node.render } : {})}
            >
              <Icon className="size-3.5! text-fg-tertiary!" stroke={1.75} />
              <span>{node.name}</span>
            </SidebarMenuSubButton>
            {node.unread ? (
              <span className="pointer-events-none absolute end-1.5 top-1/2 -translate-y-1/2 text-xs text-fg-tertiary tabular-nums">
                {count(node.unread)}
              </span>
            ) : null}
          </SidebarMenuSubItem>
        );
      })}
    </>
  );
}

/**
 * The mailboxes of the sidebar: one row per mailbox (its inbox, color and unread count) with a
 * disclosure for its provider labels or folders, nested as on the provider. Rendered inside a
 * sidebar section, which carries the title.
 */
export function MailboxNav({ mailboxes, expanded, onExpandedChange }: MailboxNavProps) {
  if (mailboxes.length === 0) return null;
  return (
    <SidebarMenu className="gap-px" data-testid="mailbox-nav">
      {mailboxes.map((mailbox) => {
        const open = expanded.has(mailbox.id);
        return (
          <Collapsible
            key={mailbox.id}
            open={open}
            onOpenChange={(next) => onExpandedChange(mailbox.id, next)}
            render={<SidebarMenuItem data-testid="mailbox-nav-item" data-mailbox={mailbox.id} />}
          >
            <SidebarMenuButton
              isActive={mailbox.active}
              title={mailbox.note ? `${mailbox.address}\n${mailbox.note}` : mailbox.address}
              className="gap-2 pe-12 text-fg-secondary data-active:bg-selected data-active:font-medium data-active:text-fg"
              {...(mailbox.render ? { render: mailbox.render } : {})}
            >
              {/* The dot sits in the 16px icon slot, so the label lines up with the other items. */}
              <span className="flex size-4 shrink-0 items-center justify-center">
                <MailboxDot color={mailbox.color} />
              </span>
              <span className="truncate">{mailbox.name}</span>
              {mailbox.mark ? (
                <IconUsers
                  role="img"
                  aria-label={mailbox.mark.label}
                  data-testid="mailbox-mark"
                  className="size-3.5! shrink-0 text-fg-tertiary"
                  stroke={1.75}
                />
              ) : null}
              {mailbox.note ? (
                <IconCopy
                  role="img"
                  aria-label={mailbox.note}
                  data-testid="mailbox-also-connected"
                  className="size-3.5! shrink-0 text-fg-tertiary"
                  stroke={1.75}
                />
              ) : null}
            </SidebarMenuButton>
            {mailbox.labels.length > 0 ? (
              // The disclosure sits right after the label: an invisible copy of the label (same
              // box as the button's) pushes the trigger to the label's end.
              <div className="pointer-events-none absolute start-8 end-12 top-0 flex h-sidebar-item items-center gap-1 text-ui">
                <span
                  aria-hidden
                  className="invisible min-w-0 truncate peer-data-active/menu-button:font-medium"
                >
                  {mailbox.name}
                </span>
                <CollapsibleTrigger
                  aria-label={`${open ? 'Hide' : 'Show'} labels of ${mailbox.name}`}
                  className="pointer-events-auto flex size-5 shrink-0 items-center justify-center rounded-sm text-fg-faint outline-none hover:bg-hover hover:text-fg-secondary focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <IconChevronRight
                    className={cn(
                      'size-3 transition-transform duration-(--cp-duration-fast)',
                      open && 'rotate-90',
                    )}
                    stroke={2}
                  />
                </CollapsibleTrigger>
              </div>
            ) : null}
            {mailbox.status || mailbox.unread ? (
              // Pinned to the mailbox's own row, so it stays there when the labels below are open.
              <SidebarMenuBadge className="top-0 h-sidebar-item translate-y-0">
                {mailbox.status ?? count(mailbox.unread)}
              </SidebarMenuBadge>
            ) : null}
            <CollapsibleContent>
              <SidebarMenuSub className="me-0 ms-4 gap-px border-sidebar-border py-0.5 pe-0 ps-1.5">
                <LabelItems nodes={mailbox.labels} />
              </SidebarMenuSub>
            </CollapsibleContent>
          </Collapsible>
        );
      })}
    </SidebarMenu>
  );
}
