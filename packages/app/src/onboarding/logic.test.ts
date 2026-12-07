// SPDX-License-Identifier: AGPL-3.0-only

import { defaultUserSetting } from '@cophrase/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  nextStep,
  onboardingGateDecision,
  previousStep,
  setOnboardingEnabled,
  shouldShowOnboarding,
  type OnboardingInputs,
} from './logic.ts';

const fresh: OnboardingInputs = {
  settingsReady: true,
  mailEnabled: true,
  mailboxesReady: true,
  mailboxCount: 0,
  onboarding: defaultUserSetting('onboarding'),
};
const started = { ...fresh.onboarding, startedAt: '2026-11-07T10:00:00.000Z' };

afterEach(() => setOnboardingEnabled(true));

describe('onboarding', () => {
  it('opens on a fresh install with no mail linked', () => {
    expect(shouldShowOnboarding(fresh)).toBe(true);
  });

  it('waits for settings and mailboxes, and needs the mail module', () => {
    expect(shouldShowOnboarding({ ...fresh, settingsReady: false })).toBe(false);
    expect(shouldShowOnboarding({ ...fresh, mailboxesReady: false })).toBe(false);
    expect(shouldShowOnboarding({ ...fresh, mailEnabled: false })).toBe(false);
  });

  it('never opens for someone who linked mail before setup existed', () => {
    expect(shouldShowOnboarding({ ...fresh, mailboxCount: 2 })).toBe(false);
  });

  it('resumes after an account was linked mid-setup, until finished', () => {
    expect(shouldShowOnboarding({ ...fresh, mailboxCount: 1, onboarding: started })).toBe(true);
    expect(
      shouldShowOnboarding({
        ...fresh,
        mailboxCount: 1,
        onboarding: { ...started, completedAt: '2026-11-07T10:05:00.000Z' },
      }),
    ).toBe(false);
  });

  it('can be turned off by the shell', () => {
    setOnboardingEnabled(false);
    expect(shouldShowOnboarding(fresh)).toBe(false);
  });

  it('moves through the steps in order', () => {
    expect(nextStep('account')).toBe('look');
    expect(nextStep('ai')).toBe('tips');
    expect(nextStep('tips')).toBeNull();
    expect(previousStep('account')).toBeNull();
    expect(previousStep('look')).toBe('account');
  });

  describe('the inbox gate', () => {
    const gate = {
      ...fresh,
      mailboxCount: 2,
      atInbox: true,
      serverLoading: false,
      settledHere: false,
      timedOut: false,
    };

    it('waits blank on a first run until settings and mailboxes are known', () => {
      expect(onboardingGateDecision({ ...gate, serverLoading: true })).toBe('wait');
      expect(onboardingGateDecision({ ...gate, settingsReady: false })).toBe('wait');
      expect(onboardingGateDecision({ ...gate, mailboxesReady: false })).toBe('wait');
    });

    it('opens setup, or the inbox, once known', () => {
      expect(onboardingGateDecision({ ...gate, mailboxCount: 0 })).toBe('welcome');
      expect(onboardingGateDecision(gate)).toBe('shell');
    });

    it('shows the inbox at once for someone settled on this device, or after the wait limit', () => {
      expect(onboardingGateDecision({ ...gate, serverLoading: true, settledHere: true })).toBe(
        'shell',
      );
      expect(onboardingGateDecision({ ...gate, settingsReady: false, timedOut: true })).toBe(
        'shell',
      );
    });

    it('never holds other pages, servers without mail, or runs with setup off', () => {
      expect(onboardingGateDecision({ ...gate, serverLoading: true, atInbox: false })).toBe(
        'shell',
      );
      expect(onboardingGateDecision({ ...gate, mailEnabled: false, settingsReady: false })).toBe(
        'shell',
      );
      setOnboardingEnabled(false);
      expect(onboardingGateDecision({ ...gate, serverLoading: true })).toBe('shell');
    });
  });
});
