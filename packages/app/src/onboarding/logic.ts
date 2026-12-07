// SPDX-License-Identifier: AGPL-3.0-only

// First-run setup: when it shows, and how its steps move.
import { ONBOARDING_STEPS, type OnboardingStep, type UserSettingValue } from '@cophrase/contracts';

type Onboarding = UserSettingValue<'onboarding'>;

let enabled = true;

/** Shells turn setup off where nobody can complete it (automated runs of the desktop app). */
export function setOnboardingEnabled(value: boolean): void {
  enabled = value;
}
export function onboardingEnabled(): boolean {
  return enabled;
}

export interface OnboardingInputs {
  /** Settings have synced, so `onboarding` is the server's value. */
  settingsReady: boolean;
  /** The server offers mail (setup is about linking it). */
  mailEnabled: boolean;
  /** Mailboxes have loaded. */
  mailboxesReady: boolean;
  mailboxCount: number;
  onboarding: Onboarding;
}

/**
 * Setup opens for someone with no mail linked who has not finished or skipped it, and resumes
 * for anyone who started it (even after linking an account). People who linked mail before
 * setup existed never see it. Nothing is decided until settings and mailboxes have loaded.
 */
export function shouldShowOnboarding(input: OnboardingInputs): boolean {
  if (!enabled || !input.settingsReady || !input.mailEnabled || !input.mailboxesReady) return false;
  if (input.onboarding.completedAt) return false;
  return input.onboarding.startedAt !== null || input.mailboxCount === 0;
}

/** What the inbox route shows while first-run setup may still apply. */
export type OnboardingGateDecision = 'shell' | 'welcome' | 'wait';

export interface OnboardingGateInputs extends OnboardingInputs {
  /** On the inbox (`/`), the only page that redirects to setup. */
  atInbox: boolean;
  /** Session and capabilities are still loading, so `mailEnabled` isn't known yet. */
  serverLoading: boolean;
  /** This device has seen this person settle past setup before. */
  settledHere: boolean;
  /** Waiting took too long: show the inbox rather than a blank page. */
  timedOut: boolean;
}

/**
 * Whether the inbox shows, setup opens, or the page waits (blank, in setup's background) until
 * that is known, so a first run never flashes the inbox's sidebar and skeleton before setup.
 * Returning people on this device skip the wait: the inbox shows at once, as before.
 */
export function onboardingGateDecision(input: OnboardingGateInputs): OnboardingGateDecision {
  if (!enabled || !input.atInbox) return 'shell';
  if (shouldShowOnboarding(input)) return 'welcome';
  const decided =
    !input.serverLoading && (!input.mailEnabled || (input.settingsReady && input.mailboxesReady));
  if (decided || input.settledHere || input.timedOut) return 'shell';
  return 'wait';
}

export function stepIndex(step: OnboardingStep): number {
  return ONBOARDING_STEPS.indexOf(step);
}

export function nextStep(step: OnboardingStep): OnboardingStep | null {
  return ONBOARDING_STEPS[stepIndex(step) + 1] ?? null;
}

export function previousStep(step: OnboardingStep): OnboardingStep | null {
  const index = stepIndex(step);
  return index > 0 ? ONBOARDING_STEPS[index - 1]! : null;
}
