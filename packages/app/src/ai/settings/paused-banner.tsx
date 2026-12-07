// SPDX-License-Identifier: AGPL-3.0-only

// The AI paused banner: why AI stopped (a daily limit, the provider's key, the provider being
// unreachable, or a reason a server module gave) and Resume. Shown over the app while `ai_state.pausedReason` is set.
import { AI_COMMANDS, ResumeAiResult, type AiPauseReason, type AiState } from '@cophrase/contracts';
import { Button, buttonVariants, InlineNotice, toast } from '@cophrase/ui';
import { IconPlayerPause } from '@tabler/icons-react';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { extensionTexts } from '../../extension/install.ts';
import { describeAiError, runAiCommand } from './api.ts';
import { useAiAvailable, useAiState } from './data.ts';
import { asLink, useSettingsTarget } from '../../workspace/settings-links.ts';

/**
 * The banner's one-line reason. Plain text; never a provider message. An installed extension's
 * text for the reason wins; else the built-in text, else a generic line.
 */
export function pausedText(
  reason: string,
  until: string | null,
  format: (iso: string) => string = (iso) =>
    new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
): string {
  const added = addedPausedText(reason, until);
  if (added) return added;
  switch (reason) {
    case 'daily_ceiling':
      return until
        ? `AI is paused: today’s AI limit was reached. It resumes at ${format(until)}.`
        : 'AI is paused: today’s AI limit was reached. It resumes at midnight.';
    case 'provider_auth':
      return 'AI is paused: your provider didn’t accept the key. Check AI settings, then resume.';
    case 'provider_unreachable':
      return 'AI is paused: your provider can’t be reached. Check AI settings, then resume.';
    default:
      return until ? `AI is paused. It resumes at ${format(until)}.` : 'AI is paused.';
  }
}

/** An installed extension's text for a pause reason, or undefined. */
function addedPausedText(reason: string, until: string | null): string | undefined {
  const reasons = extensionTexts().aiPauseReasons;
  if (!Object.hasOwn(reasons, reason)) return undefined;
  try {
    const text = reasons[reason]?.(until ? new Date(until) : null);
    return text ? `${text.title}: ${text.body}` : undefined;
  } catch {
    // Logged where the extension's texts are merged; the app's own line shows instead.
    return undefined;
  }
}

export function pendingText(count: number): string {
  if (count === 0) return '';
  return count === 1 ? ' 1 new message is waiting.' : ` ${count} new messages are waiting.`;
}

/** The "still paused" toast's id: one at a time, dismissed once AI runs again. */
export const STILL_PAUSED_TOAST = 'ai-still-paused';

type Toasts = Pick<typeof toast, 'error' | 'message' | 'dismiss'>;

/**
 * Tells the user how a Resume went. Still paused: one "still paused" toast (replacing an earlier
 * one). Resumed: that toast is dismissed, and skipped mail is offered as a backfill.
 */
export function announceResume(
  result: ReturnType<typeof ResumeAiResult.parse>,
  pausedReason: AiPauseReason,
  toasts: Toasts = toast,
): void {
  if (!result.resumed) {
    toasts.error('AI is still paused', {
      id: STILL_PAUSED_TOAST,
      description: pausedText(result.pausedReason ?? pausedReason, null),
    });
    return;
  }
  toasts.dismiss(STILL_PAUSED_TOAST);
  if (result.skipped > 0) {
    toasts.message(
      result.skipped === 1
        ? '1 older message was skipped while AI was paused'
        : `${result.skipped} older messages were skipped while AI was paused`,
      { description: 'Run a label backfill to label them.' },
    );
  }
}

export function PausedNotice({ state }: { state: AiState & { pausedReason: AiPauseReason } }) {
  const aiSettings = useSettingsTarget('ai');
  const [busy, setBusy] = useState(false);
  const resume = async () => {
    setBusy(true);
    try {
      const raw = await runAiCommand(AI_COMMANDS.resume, {});
      announceResume(ResumeAiResult.parse(raw), state.pausedReason);
    } catch (error) {
      toast.error('Couldn’t resume AI', { description: describeAiError(error) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <InlineNotice
      role="status"
      className="pointer-events-auto w-full max-w-xl border border-border bg-app shadow-popover"
      data-testid="ai-paused-banner"
      data-reason={state.pausedReason}
      icon={<IconPlayerPause aria-hidden />}
      action={
        <div className="flex items-center gap-1">
          {state.pausedReason === 'daily_ceiling' ? null : (
            <Link
              {...asLink(aiSettings)}
              data-testid="ai-paused-settings"
              className={buttonVariants({ size: 'sm', variant: 'ghost' })}
            >
              AI settings
            </Link>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            data-testid="ai-resume"
            onClick={() => void resume()}
          >
            Resume
          </Button>
        </div>
      }
    >
      <span data-testid="ai-paused-text">
        {pausedText(state.pausedReason, state.pausedUntil)}
        {pendingText(state.pendingSincePause)}
      </span>
    </InlineNotice>
  );
}

function PausedBannerInner() {
  const state = useAiState();
  const paused = Boolean(state?.pausedReason);
  // AI running again by any route (a Resume here or elsewhere, midnight): no stale toast.
  useEffect(() => {
    if (!paused) toast.dismiss(STILL_PAUSED_TOAST);
  }, [paused]);
  if (!state?.pausedReason) return null;
  return (
    // Floats over the page, so pages that fill the screen don't scroll by its height; the right
    // padding keeps it clear of the AI dock's launcher (bottom right).
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-30 flex justify-center ps-gutter pe-16">
      <PausedNotice state={{ ...state, pausedReason: state.pausedReason }} />
    </div>
  );
}

/** Mounted once in the shell: nothing unless the server has AI and it is paused. */
export function AiPausedBanner() {
  return useAiAvailable() ? <PausedBannerInner /> : null;
}
