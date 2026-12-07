// SPDX-License-Identifier: AGPL-3.0-only

// AI label presets for the label editor (the `labelPresets` registry, one step each): applying one
// creates an app label with its definition through `mail.label.create`. Each is an AI label;
// Newsletters also ships a filter variant (list mail). The preset is named Priority, not
// Important, so it is never confused with the provider's own label. Hidden presets are not listed
// in the sidebar by default (they feed automations: auto-drafts, follow-up nudge).
import type { LabelPreset, LabelPresetList } from '@cophrase/contracts';
import type { ModuleLabelPreset, ServerModule } from '@cophrase/server';

const ai = (
  instruction: string,
  appliesTo: 'received' | 'sent' = 'received',
): ModuleLabelPreset['definition'] => ({
  kind: 'ai',
  instruction,
  threshold: 0.7,
  examples: [],
  appliesTo,
});

/**
 * Automated calendar mail (invitations, responses, cancellations) is none of Receipts, Priority
 * or Needs reply: the live calibration scored such notices high on all three.
 */
export const CALENDAR_EXCLUSION =
  'Not automated calendar notifications: meeting invitations, RSVP responses (accepted, ' +
  'declined, tentative), cancellations or updates.';

export const LABEL_PRESETS: readonly ModuleLabelPreset[] = [
  {
    key: 'newsletters',
    name: 'Newsletters',
    definition: ai(
      'Newsletters, digests, marketing and other bulk mail sent to a list rather than written to the user personally.',
    ),
  },
  {
    key: 'newsletters_filter',
    name: 'Newsletters',
    definition: { kind: 'filter', match: [{ kind: 'listMail', negated: false }] },
  },
  {
    key: 'receipts',
    name: 'Receipts',
    definition: ai(
      'Receipts, invoices, order confirmations, payment confirmations, refunds and shipping notices. ' +
        CALENDAR_EXCLUSION,
    ),
  },
  {
    key: 'priority',
    name: 'Priority',
    definition: ai(
      'Mail that needs the user’s attention soon: written by a real person to the user, time-sensitive or important to their work or life. Not newsletters, notifications or marketing. ' +
        CALENDAR_EXCLUSION,
    ),
  },
  {
    key: 'needs_reply',
    name: 'Needs reply',
    hidden: true,
    definition: ai(
      'Mail from a real person that asks the user a question or a favour, or otherwise expects the user to reply. ' +
        CALENDAR_EXCLUSION,
    ),
  },
  {
    key: 'suspicious',
    name: 'Suspicious',
    definition: ai(
      'Likely phishing, scams or impersonation: urgent requests for money, passwords, codes or gift cards, a sender that does not match who it claims to be, or unexpected links and attachments.',
    ),
  },
  {
    key: 'expects_reply',
    name: 'Expects reply',
    hidden: true,
    definition: ai(
      'Mail the user sent that asks a question or makes a request, so the user expects an answer.',
      'sent',
    ),
  },
];

/** Every module's presets, in module order. */
export function labelPresetRegistry(modules: readonly ServerModule[]): LabelPresetList {
  const presets: LabelPreset[] = modules.flatMap((module) =>
    (module.labelPresets ?? []).map((preset) => ({
      key: preset.key,
      name: preset.name,
      definition: preset.definition,
      hidden: preset.hidden ?? false,
    })),
  );
  return { presets };
}
