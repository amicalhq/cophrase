// SPDX-License-Identifier: AGPL-3.0-only

// First-run setup at /welcome: link mail, choose the look, optional AI, a few shortcuts. Each
// step is saved to `user_settings.onboarding`, so quitting and coming back resumes it.
import {
  MAILBOX_LINK_REFUSALS,
  ONBOARDING_STEPS,
  defaultUserSetting,
  type OnboardingStep,
  type ShortcutActionId,
} from '@cophrase/contracts';
import { BUILT_IN_THEMES, type DensityName } from '@cophrase/theme';
import {
  BRAND_MARK_URL,
  Button,
  Card,
  CardRow,
  ProviderIcon,
  SettingsListRow,
  ShortcutKeys,
  SkeletonRows,
  ThemePreview,
  ToggleGroup,
  ToggleGroupItem,
  cn,
  toast,
  useTheme,
} from '@cophrase/ui';
import { IconArrowLeft, IconCheck, IconMailPlus } from '@tabler/icons-react';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useAppearance } from '../appearance.tsx';
import { useAiSettings } from '../ai/settings/data.ts';
import { AiUnavailable, useAiGate } from '../ai/settings/gate.tsx';
import { ProvidersCard } from '../ai/settings/providers-card.tsx';
import { useServer } from '../data.ts';
import { display, useShortcutSettings } from '../keyboard/engine.ts';
import { useMailboxes } from '../mail/hooks.ts';
import { mailStore } from '../mail/store.ts';
import {
  LinkRefusalDialog,
  linkRefusalFromSearch,
  type LinkRefusal,
} from '../mail/link-refusal.tsx';
import { oauthErrorText } from '../errors.ts';
import { Region } from '../extension/use.tsx';
import { OfflineNotice } from '../offline.tsx';
import {
  AddAccountDialog,
  ImapDialog,
  ProviderButtons,
  statusText,
} from '../routes/settings/accounts.tsx';
import { ModePicker } from '../routes/settings/appearance.tsx';
import { useUserSetting } from '../settings.ts';
import { radioGroupKeyDown } from '../radio-keys.ts';
import { nextStep, previousStep, stepIndex } from './logic.ts';
import type { ImapPresetKey } from '../mail/imap-presets.ts';

const DEFAULTS = defaultUserSetting('onboarding');
const isRefusalCode = (code: string) => (MAILBOX_LINK_REFUSALS as readonly string[]).includes(code);
const ICON = { size: 16, stroke: 1.75 } as const;

function StepHeader({
  step,
  title,
  children,
}: {
  step: OnboardingStep;
  title: string;
  children: ReactNode;
}) {
  // Each step replaces the last, and the button that moved here goes with it: put focus on
  // the new heading so keyboard and screen-reader users land on the step.
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-xs text-fg-tertiary">
        Step {stepIndex(step) + 1} of {ONBOARDING_STEPS.length}
      </p>
      <h1 ref={heading} tabIndex={-1} className="text-xl font-semibold text-fg outline-none">
        {title}
      </h1>
      <p className="text-ui text-fg-secondary">{children}</p>
    </div>
  );
}

function AccountStep({
  onNext,
  linkError,
  linkSearch,
}: {
  onNext: () => void;
  linkError?: string | undefined;
  linkSearch?: Record<string, unknown> | undefined;
}) {
  const { entries, ready } = useMailboxes();
  const [adding, setAdding] = useState(false);
  // A link rule refused the account: say where it already is (a dialog, not a toast).
  const [refusal, setRefusal] = useState<LinkRefusal | null>(() =>
    linkSearch ? linkRefusalFromSearch(linkSearch) : null,
  );
  const [imap, setImap] = useState<{ open: boolean; preset?: ImapPresetKey }>({ open: false });
  // Back from a web sign-in redirect: pick up the new mailbox, or say why it failed.
  useEffect(() => {
    void mailStore()
      .resync()
      .catch(() => {});
    if (linkError && !isRefusalCode(linkError))
      toast.error('Couldn’t add the account', {
        id: 'onboarding-link-error',
        description: oauthErrorText(linkError),
      });
  }, [linkError]);
  const linked = entries.length > 0;
  return (
    <>
      <StepHeader step="account" title="Link your email">
        Connect the inbox you want to use. You can add more later.
      </StepHeader>
      {!ready ? (
        <SkeletonRows count={2} />
      ) : linked ? (
        <>
          <Card data-testid="onboarding-accounts">
            {entries.map(({ mailbox }) => (
              <SettingsListRow
                key={mailbox.id}
                leading={<ProviderIcon provider={mailbox.provider} className="size-7" />}
                title={mailbox.address}
                meta={statusText(mailbox).text}
              >
                <IconCheck {...ICON} className="text-brand" aria-label="Linked" />
              </SettingsListRow>
            ))}
          </Card>
          <StepFooter
            back={null}
            secondary={
              <Button
                variant="ghost"
                onClick={() => setAdding(true)}
                data-testid="onboarding-add-another"
              >
                <IconMailPlus {...ICON} />
                Add another
              </Button>
            }
            primary={
              <Button onClick={onNext} data-testid="onboarding-continue">
                Continue
              </Button>
            }
          />
        </>
      ) : (
        <>
          <ProviderButtons
            onImap={(preset) => setImap(preset ? { open: true, preset } : { open: true })}
          />
          <Region name="onboarding.account" />
        </>
      )}
      <AddAccountDialog open={adding} onOpenChange={setAdding} />
      <ImapDialog
        open={imap.open}
        // Closing keeps the preset, so the form doesn't change while the dialog fades out.
        onOpenChange={(open) => setImap((current) => ({ ...current, open }))}
        {...(imap.preset ? { preset: imap.preset } : {})}
      />
      <LinkRefusalDialog refusal={refusal} onClose={() => setRefusal(null)} />
    </>
  );
}

const DENSITIES: { value: DensityName; label: string }[] = [
  { value: 'compact', label: 'Compact' },
  { value: 'default', label: 'Default' },
];

function LookStep({ onBack, onNext }: { onBack: () => void; onNext: () => void }) {
  const labelId = useId();
  const { appearance, patchAppearance } = useAppearance();
  const { mode, density, setDensity } = useTheme();
  const pick = (themeId: string) =>
    void patchAppearance({ themeId }).catch(() => toast('Couldn’t change the theme'));
  return (
    <>
      <StepHeader step="look" title="Make it yours">
        Pick a theme and how dense lists feel. You can change these, or make your own theme, in
        Settings → Appearance.
      </StepHeader>
      <div className="flex flex-col gap-2.5">
        <span id={labelId} className="text-ui font-medium text-fg">
          Theme
        </span>
        <div
          role="radiogroup"
          aria-labelledby={labelId}
          data-testid="onboarding-themes"
          className="grid grid-cols-2 gap-3"
          onKeyDown={(event) =>
            radioGroupKeyDown(
              event,
              BUILT_IN_THEMES.map((theme) => theme.id),
              appearance.themeId,
              pick,
            )
          }
        >
          {BUILT_IN_THEMES.map((theme) => {
            const selected = appearance.themeId === theme.id;
            return (
              <button
                key={theme.id}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={theme.name}
                tabIndex={selected ? 0 : -1}
                onClick={() => pick(theme.id)}
                className="group flex flex-col gap-1.5 rounded-lg text-start outline-none"
              >
                <span
                  className={cn(
                    'flex h-20 overflow-hidden rounded-lg ring-1 ring-border transition-shadow duration-(--cp-duration-fast) group-hover:ring-border-strong group-focus-visible:ring-2 group-focus-visible:ring-ring',
                    selected && 'ring-2 ring-brand group-hover:ring-brand',
                  )}
                >
                  <ThemePreview theme={theme} mode={mode} />
                </span>
                <span className={cn('text-xs', selected ? 'text-fg' : 'text-fg-secondary')}>
                  {theme.name}
                </span>
              </button>
            );
          })}
        </div>
      </div>
      <Card>
        <ModePicker />
        <CardRow label="Density" description="Row height and spacing in lists.">
          <ToggleGroup
            aria-label="Density"
            variant="segmented"
            size="sm"
            value={[density]}
            onValueChange={(value: string[]) => {
              const next = value[0] as DensityName | undefined;
              if (next) setDensity(next);
            }}
          >
            {DENSITIES.map(({ value, label }) => (
              <ToggleGroupItem key={value} value={value}>
                {label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </CardRow>
      </Card>
      <StepFooter
        back={onBack}
        primary={
          <Button onClick={onNext} data-testid="onboarding-continue">
            Continue
          </Button>
        }
      />
    </>
  );
}

function AiProviders() {
  const { value, ready } = useAiSettings();
  if (!ready) return <SkeletonRows count={2} />;
  return <ProvidersCard settings={value} />;
}

function AiStep({ onBack, onNext }: { onBack: () => void; onNext: () => void }) {
  const { available, loading } = useAiGate();
  return (
    <>
      <StepHeader step="ai" title="Bring your own AI (optional)">
        Add a key from a provider you use, or a local model, for drafting, summaries and triage.
        Nothing is sent anywhere until you add one. You can skip this.
      </StepHeader>
      {available ? <AiProviders /> : <AiUnavailable loading={loading} />}
      <StepFooter
        back={onBack}
        secondary={
          available ? (
            <Button variant="ghost" onClick={onNext} data-testid="onboarding-skip-ai">
              Skip
            </Button>
          ) : null
        }
        primary={
          <Button onClick={onNext} data-testid="onboarding-continue">
            Continue
          </Button>
        }
      />
    </>
  );
}

const TIPS: { action: ShortcutActionId; label: string }[] = [
  { action: 'list.next', label: 'Next conversation' },
  { action: 'list.previous', label: 'Previous conversation' },
  { action: 'thread.done', label: 'Mark done' },
  { action: 'thread.reply', label: 'Reply' },
  { action: 'compose.new', label: 'New message' },
  { action: 'palette.open', label: 'Every command' },
];

function TipsStep({ onBack, onFinish }: { onBack: () => void; onFinish: () => void }) {
  const { resolved } = useShortcutSettings();
  return (
    <>
      <StepHeader step="tips" title="A few keys to start">
        CoPhrase is fastest from the keyboard. These are enough for a first day; the full list is in
        Settings → Shortcuts.
      </StepHeader>
      <Card data-testid="onboarding-tips">
        {TIPS.map(({ action, label }) => {
          const binding = resolved.bindings[action][0];
          return (
            <CardRow key={action} label={label}>
              {binding ? <ShortcutKeys shortcut={display(binding)} /> : null}
            </CardRow>
          );
        })}
      </Card>
      <StepFooter
        back={onBack}
        primary={
          <Button onClick={onFinish} data-testid="onboarding-finish">
            Go to inbox
          </Button>
        }
      />
    </>
  );
}

function StepFooter({
  back,
  secondary,
  primary,
}: {
  back: (() => void) | null;
  secondary?: ReactNode;
  primary: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3 pt-2">
      {back ? (
        <Button variant="ghost" onClick={back} className="-ml-2 text-fg-tertiary">
          <IconArrowLeft {...ICON} />
          Back
        </Button>
      ) : (
        <span />
      )}
      <div className="flex items-center gap-2">
        {secondary}
        {primary}
      </div>
    </div>
  );
}

const STEP_NAMES: Record<OnboardingStep, string> = {
  account: 'Link email',
  look: 'Look',
  ai: 'AI',
  tips: 'Shortcuts',
};

export function OnboardingPage({
  linkError,
  linkSearch,
}: {
  linkError?: string | undefined;
  linkSearch?: Record<string, unknown> | undefined;
}) {
  const navigate = useNavigate();
  const server = useServer();
  const { value, ready, patch } = useUserSetting('onboarding', DEFAULTS);
  const mailboxes = useMailboxes();

  // Mark setup as started once, so it resumes even after an account is linked. Someone who
  // already has mail and never started setup (a typed /welcome) goes to the inbox instead.
  useEffect(() => {
    if (!ready || !mailboxes.ready || value.startedAt !== null || value.completedAt !== null)
      return;
    if (mailboxes.entries.length > 0) void navigate({ to: '/', replace: true });
    else void patch({ startedAt: new Date().toISOString() }).catch(() => {});
  }, [ready, mailboxes.ready, mailboxes.entries.length, value, patch, navigate]);

  const go = (step: OnboardingStep | null) => {
    if (step) void patch({ step }).catch(() => toast('Couldn’t save your progress'));
  };
  const finish = () => {
    void patch({ completedAt: new Date().toISOString() })
      .then(() => navigate({ to: '/', replace: true }))
      .catch(() => toast('Couldn’t finish setup. Check your connection and try again.'));
  };

  const step = value.step;
  const body =
    !ready || server.state === 'loading' ? (
      <SkeletonRows count={4} />
    ) : server.state === 'unreachable' ? (
      <OfflineNotice />
    ) : step === 'account' ? (
      <AccountStep
        onNext={() => go(nextStep(step))}
        linkError={linkError}
        linkSearch={linkSearch}
      />
    ) : step === 'look' ? (
      <LookStep onBack={() => go(previousStep(step))} onNext={() => go(nextStep(step))} />
    ) : step === 'ai' ? (
      <AiStep onBack={() => go(previousStep(step))} onNext={() => go(nextStep(step))} />
    ) : (
      <TipsStep onBack={() => go(previousStep(step))} onFinish={finish} />
    );

  return (
    <div className="flex min-h-dvh flex-col bg-sidebar" data-testid="onboarding">
      <div data-app-region="drag" className="hidden h-titlebar shrink-0 titlebar:block" />
      <header className="grid grid-cols-3 items-center gap-4 px-6 py-3">
        <span className="flex items-center gap-2.5 text-lg font-semibold tracking-tight text-fg">
          <img src={BRAND_MARK_URL} alt="" className="size-7 rounded-md" />
          CoPhrase
        </span>
        <ol aria-label="Setup progress" className="flex items-center gap-1.5 justify-self-center">
          {ONBOARDING_STEPS.map((name) => (
            <li
              key={name}
              aria-current={name === step ? 'step' : undefined}
              className={cn(
                'h-1 w-6 rounded-full bg-border-strong transition-colors duration-(--cp-duration-base)',
                stepIndex(name) <= stepIndex(step) && 'bg-brand',
              )}
            >
              <span className="sr-only">{STEP_NAMES[name]}</span>
            </li>
          ))}
        </ol>
        {/* Setup can't be skipped until mail is linked: without it the app is an empty inbox. */}
        {mailboxes.entries.length > 0 ? (
          <Button
            variant="ghost"
            size="sm"
            className="justify-self-end text-fg-tertiary"
            onClick={finish}
            data-testid="onboarding-skip-all"
          >
            Skip setup
          </Button>
        ) : null}
      </header>
      <main className="flex flex-1 justify-center px-4 pt-4 pb-12 sm:pt-10">
        <div className="flex w-full max-w-xl flex-col gap-6 self-start rounded-xl bg-background p-6 ring-1 ring-border sm:p-8">
          {body}
        </div>
      </main>
    </div>
  );
}
