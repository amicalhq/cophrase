// SPDX-License-Identifier: AGPL-3.0-only

// The AI consent and reports of AI output on the client. The consent: the `ai` capability's
// `consent` says whether the person agreed to send content to the AI provider here and whom a
// consent screen names; `ai.consent.set` records the answer (online only, so the AI call that
// waited on it sees it); an AI call made without it ends with `consent_required`. Reports:
// `ai.output.report` sends a run id (the output's id), a reason and an optional note, never the
// output itself.
import {
  AI_COMMANDS,
  AI_CONSENT_REQUIRED,
  AiCapability,
  CAPABILITY_KEYS,
  type AiConsentResult,
  type AiConsentState,
  type AiOutputReportReason,
  type CapabilitiesResponse,
  type CommandResponse,
  type ReportAiOutputResult,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { ApiClient } from '../api.ts';
import type { AiCommandOutcome } from './api.ts';

function outcome<T>(response: CommandResponse): AiCommandOutcome<T> {
  return response.status === 'applied'
    ? { ok: true, result: response.result as T }
    : { ok: false, error: response.error };
}

/**
 * The caller's consent state in the capabilities' workspace, or null when the server reports
 * none (no AI there, or a server from before the field: read the `ai` setting instead).
 */
export function aiConsentOf(capabilities: CapabilitiesResponse | undefined): AiConsentState | null {
  const raw = capabilities?.capabilities[CAPABILITY_KEYS.ai];
  if (!raw) return null;
  const parsed = AiCapability.safeParse(raw);
  return parsed.success ? (parsed.data.consent ?? null) : null;
}

/** Whether an AI error code (a chat turn's `error` chunk, a refusal's detail) asks for consent. */
export function isConsentRequired(code: string | null | undefined): boolean {
  return code === AI_CONSENT_REQUIRED;
}

/** `ai.consent.set`: agrees to send content to the AI provider (`agreed: false` withdraws). */
export async function setAiConsent(
  api: ApiClient,
  agreed: boolean,
): Promise<AiCommandOutcome<AiConsentResult>> {
  return outcome(await api.commands.send({ type: AI_COMMANDS.setConsent, payload: { agreed } }));
}

/** `ai.output.report`: reports one of the caller's runs (answer, draft or summary). */
export async function reportAiOutput(
  api: ApiClient,
  report: { runId: Id<'run'>; reason: AiOutputReportReason; note?: string | undefined },
): Promise<AiCommandOutcome<ReportAiOutputResult>> {
  const note = report.note?.trim();
  return outcome(
    await api.commands.send({
      type: AI_COMMANDS.reportOutput,
      payload: { runId: report.runId, reason: report.reason, ...(note ? { note } : {}) },
    }),
  );
}

/** The reasons as a report screen lists them, in order. */
export const AI_REPORT_REASON_LABELS: Record<AiOutputReportReason, string> = {
  offensive: 'Offensive or hateful',
  harmful: 'Harmful or dangerous',
  sexual: 'Sexual content',
  inaccurate: 'Wrong or misleading',
  privacy: 'Shares private information',
  other: 'Something else',
};

/** "Anthropic", "OpenAI and Anthropic", "A, B and C"; "your AI provider" when none is named. */
export function processorsText(processors: readonly string[]): string {
  if (processors.length === 0) return 'your AI provider';
  if (processors.length === 1) return processors[0]!;
  return `${processors.slice(0, -1).join(', ')} and ${processors.at(-1)!}`;
}
