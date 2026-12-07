// SPDX-License-Identifier: AGPL-3.0-only

import { defaultUserSetting } from '@cophrase/contracts';
import { Navigate, useLocation } from '@tanstack/react-router';
import { LINK_REFUSAL_KEYS } from '../mail/link-refusal.tsx';
import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { useServer, useSession } from '../data.ts';
import { useMailboxes } from '../mail/hooks.ts';
import { useUserSetting } from '../settings.ts';
import {
  onboardingEnabled,
  onboardingGateDecision,
  shouldShowOnboarding,
  type OnboardingGateDecision,
} from './logic.ts';

const DEFAULTS = defaultUserSetting('onboarding');
/** How long a first run waits blank for the setup decision before showing the inbox anyway. */
const WAIT_LIMIT_MS = 4000;

// Per person: this device has seen them past setup, so the inbox needn't wait for the decision.
function settledKey(userId: string): string {
  return `cophrase.onboarding.settled.${userId}`;
}
function readSettled(userId: string | undefined): boolean {
  if (!userId) return false;
  try {
    return globalThis.localStorage?.getItem(settledKey(userId)) === '1';
  } catch {
    return false;
  }
}
function writeSettled(userId: string): void {
  try {
    globalThis.localStorage?.setItem(settledKey(userId), '1');
  } catch {
    // Storage blocked: the next load waits for the decision again, which is only slower.
  }
}

/** The blank stand-in while the decision is pending: setup's background, nothing else. */
function Waiting() {
  return <div className="min-h-dvh bg-sidebar" data-testid="onboarding-pending" />;
}

function useTimedOut(active: boolean): boolean {
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => setTimedOut(true), WAIT_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [active]);
  return timedOut;
}

function Decided({
  decision,
  children,
}: {
  decision: OnboardingGateDecision;
  children: ReactNode;
}) {
  // While the router leaves the inbox for setup, the shell renders once more at `/welcome`.
  const { pathname } = useLocation();
  if (pathname === '/welcome') return <Waiting />;
  if (decision === 'wait') return <Waiting />;
  if (decision === 'welcome') {
    // A web sign-in returns to the inbox; a failure's code goes along to setup.
    // A link rule's refusal brings its account and workspace along.
    const params = new URLSearchParams(globalThis.location?.search ?? '');
    const search = Object.fromEntries(
      LINK_REFUSAL_KEYS.flatMap((key) => {
        const value = params.get(key);
        return value ? [[key, value]] : [];
      }),
    );
    return <Navigate to="/welcome" search={search} replace />;
  }
  return <>{children}</>;
}

/**
 * The server offers mail: decides from the person's settings and mailboxes, and reports it up
 * (before paint) so the shell's place in the tree never changes.
 */
function MailDecision({
  userId,
  settledHere,
  onDecision,
}: {
  userId: string;
  settledHere: boolean;
  onDecision: (decision: OnboardingGateDecision) => void;
}) {
  const { pathname } = useLocation();
  const { value, ready } = useUserSetting('onboarding', DEFAULTS);
  const { entries, ready: mailboxesReady } = useMailboxes();
  const inputs = {
    settingsReady: ready,
    mailEnabled: true,
    mailboxesReady,
    mailboxCount: entries.length,
    onboarding: value,
  };
  const settledNow = ready && mailboxesReady && !shouldShowOnboarding(inputs);
  useEffect(() => {
    if (settledNow) writeSettled(userId);
  }, [settledNow, userId]);
  const atInbox = pathname === '/';
  const timedOut = useTimedOut(atInbox && !settledHere && !settledNow);
  const decision = onboardingGateDecision({
    ...inputs,
    atInbox,
    serverLoading: false,
    settledHere,
    timedOut,
  });
  useLayoutEffect(() => onDecision(decision), [decision, onDecision]);
  return null;
}

/**
 * Sends a first run (or an unfinished setup) from the inbox to `/welcome`, and until that is
 * known shows setup's blank background instead of the inbox, so the sidebar and skeleton never
 * flash before setup. Only the inbox redirects, so links into settings or a thread keep
 * working; servers without mail never do.
 */
export function OnboardingGate({ children }: { children: ReactNode }) {
  const server = useServer();
  const session = useSession();
  const { pathname } = useLocation();
  const [settledHere] = useState(() => readSettled(session.data?.user.id));
  const [mailDecision, setMailDecision] = useState<OnboardingGateDecision>();
  const atInbox = pathname === '/';
  const mailUser =
    onboardingEnabled() && server.state === 'ready' && server.mail ? server.session.user.id : null;
  const timedOut = useTimedOut(
    onboardingEnabled() && server.state === 'loading' && atInbox && !settledHere,
  );
  let decision: OnboardingGateDecision;
  if (mailUser) decision = mailDecision ?? (atInbox && !settledHere ? 'wait' : 'shell');
  else
    decision = onboardingGateDecision({
      settingsReady: false,
      mailEnabled: false,
      mailboxesReady: false,
      mailboxCount: 0,
      onboarding: DEFAULTS,
      atInbox,
      serverLoading: server.state === 'loading',
      settledHere,
      timedOut,
    });
  return (
    <>
      {mailUser ? (
        <MailDecision userId={mailUser} settledHere={settledHere} onDecision={setMailDecision} />
      ) : null}
      <Decided decision={decision}>{children}</Decided>
    </>
  );
}
