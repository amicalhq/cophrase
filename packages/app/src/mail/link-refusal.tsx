// SPDX-License-Identifier: AGPL-3.0-only

// A new link refused by the link rules: one link per person across their workspaces, and one per
// workspace across its members (`mailbox_linked_elsewhere`, `mailbox_linked_by_member`). The
// first says where the account already is and how to use it here; the second names nobody.
// Both reach the app as a command refusal (IMAP) or as a web sign-in's `?linkError=` with the
// account in `linkAddress` and, for another workspace, its id in `linkWorkspace`.
import { MAILBOX_LINK_REFUSALS, type MailboxLinkRefusal } from '@cophrase/contracts';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
} from '@cophrase/ui';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { accountsLink } from '../workspace/settings-links.ts';
import { useWorkspaceSummaries } from '../workspace/set.ts';

export interface LinkRefusal {
  reason: MailboxLinkRefusal;
  address: string;
  /** `mailbox_linked_elsewhere`: the caller's workspace that holds the account. */
  organizationId?: string | undefined;
  workspaceName?: string | undefined;
}

const isRefusalReason = (value: unknown): value is MailboxLinkRefusal =>
  typeof value === 'string' && (MAILBOX_LINK_REFUSALS as readonly string[]).includes(value);

/** The refusal in a command's error (`refusalError`), if it is one. */
export function linkRefusalOf(error: unknown): LinkRefusal | null {
  const details = (error as { details?: Record<string, unknown> } | null)?.details;
  if (!details || !isRefusalReason(details.reason) || typeof details.address !== 'string') {
    return null;
  }
  return {
    reason: details.reason,
    address: details.address,
    ...(typeof details.organizationId === 'string'
      ? { organizationId: details.organizationId }
      : {}),
    ...(typeof details.workspaceName === 'string' ? { workspaceName: details.workspaceName } : {}),
  };
}

/** The refusal a web sign-in returned with, if it is one. */
export function linkRefusalFromSearch(
  search: string | Record<string, unknown>,
): LinkRefusal | null {
  const get = (key: string): string | undefined => {
    if (typeof search === 'string') return new URLSearchParams(search).get(key) ?? undefined;
    const value = search[key];
    return typeof value === 'string' ? value : undefined;
  };
  const reason = get('linkError');
  const address = get('linkAddress');
  if (!isRefusalReason(reason) || !address) return null;
  const organizationId = get('linkWorkspace');
  return { reason, address, ...(organizationId ? { organizationId } : {}) };
}

/** The query keys that carry a refusal, to pass along when the app moves the user elsewhere. */
export const LINK_REFUSAL_KEYS = ['linkError', 'linkAddress', 'linkWorkspace'] as const;

export function LinkRefusalDialog({
  refusal,
  onClose,
}: {
  refusal: LinkRefusal | null;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const summaries = useWorkspaceSummaries();
  const workspace =
    refusal?.workspaceName ??
    summaries.find((summary) => summary.organization.id === refusal?.organizationId)?.organization
      .name ??
    'another workspace';
  const elsewhere = refusal?.reason === 'mailbox_linked_elsewhere';
  const openAccounts = () => {
    onClose();
    void navigate(accountsLink({ workspaceId: refusal?.organizationId }));
  };
  return (
    <AlertDialog open={refusal !== null} onOpenChange={(open) => (open ? null : onClose())}>
      <AlertDialogContent data-testid="link-refusal-dialog" data-reason={refusal?.reason}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {elsewhere
              ? `Already connected in ${workspace}`
              : 'Already connected in this workspace'}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {elsewhere
              ? `${refusal.address} is connected in ${workspace}, and its mail already shows in All inboxes. A mailbox lives in one workspace at a time. To use it here, unlink it in ${workspace} first.`
              : `${refusal?.address ?? ''} is already connected in this workspace.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          {elsewhere ? (
            <Button
              type="button"
              variant="outline"
              onClick={openAccounts}
              data-testid="link-refusal-open"
            >
              Open {workspace}’s accounts
            </Button>
          ) : null}
          <Button type="button" onClick={onClose} data-testid="link-refusal-ok">
            OK
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** The page's query as loaded (before the router normalizes the URL). */
const LANDING_SEARCH = typeof window === 'undefined' ? '' : window.location.search;

/**
 * Back from a web sign-in that a link rule refused: shows the dialog once and drops the query.
 * Mounted in the shell, since a web sign-in returns to the inbox.
 */
export function LinkRefusalReturn() {
  const [refusal, setRefusal] = useState<LinkRefusal | null>(null);
  const handled = useRef(false);
  useEffect(() => {
    if (handled.current) return;
    handled.current = true;
    const found = linkRefusalFromSearch(LANDING_SEARCH || window.location.search);
    if (!found) return;
    setRefusal(found);
    const url = new URL(window.location.href);
    for (const key of LINK_REFUSAL_KEYS) url.searchParams.delete(key);
    window.history.replaceState(window.history.state, '', url);
  }, []);
  return <LinkRefusalDialog refusal={refusal} onClose={() => setRefusal(null)} />;
}
