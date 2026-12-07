// SPDX-License-Identifier: Apache-2.0

// In-app notifications (`notifications`, scope `user`): new mail, check-in summaries, snooze
// wakes, write-back failures, failed sends, follow-up reminders, event reminders and calendar
// write failures, and AI notices (paused, briefs, approvals, proposals, paused automations,
// automation and skill notify actions, failing webhooks, proposed memories), and kinds a module
// adds (`ExtensionNotificationData`). A device shows a row only after its claim wins, so one
// device notifies per row.
import { idSchema } from '@cophrase/ids';
import { z } from 'zod';
import { AiPauseReason, AutomationPauseReason } from './ai.ts';
import { InstanceKey } from './calendar.ts';
import { DraftFailureCode } from './compose.ts';
import { TRIAGE_SKIP_REASONS } from './mail.ts';

export const NOTIFICATION_ENTITIES = { notification: 'notification' } as const;
export const NOTIFICATION_COMMANDS = {
  claim: 'notification.claim',
  dismiss: 'notification.dismiss',
} as const;

/**
 * `write_failed` code for archive, Done or snooze on a folder mailbox with no Archive folder:
 * nothing changed (the threads stay in the Inbox). Creating a top-level folder named Archive on
 * the mail server fixes it once the mailbox syncs.
 */
export const NO_ARCHIVE_FOLDER_CODE = 'no_archive_folder';

export const BuiltInNotificationData = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('new_mail'),
    mailboxId: idSchema('mbx'),
    threadId: idSchema('thr'),
    senderName: z.string().max(200),
    subject: z.string().max(300),
  }),
  z.object({
    kind: z.literal('check_in'),
    /** Threads released by this check-in. */
    count: z.number().int().nonnegative(),
    checkpoint: z.string(),
  }),
  z.object({ kind: z.literal('snooze_wake'), threadId: idSchema('thr'), subject: z.string() }),
  /** A provider rejected a triage change; it was reverted. */
  z.object({
    kind: z.literal('write_failed'),
    commandId: idSchema('cmd'),
    mailboxId: idSchema('mbx'),
    /** Threads whose change was reverted. */
    count: z.number().int().positive(),
    /** Safe to show: a ProviderError code or a skip reason, never a provider message. */
    code: z.union([z.string().max(64), z.enum(TRIAGE_SKIP_REASONS)]),
  }),
  /** A send failed permanently or may have been sent; the draft is kept for editing. */
  z.object({
    kind: z.literal('send_failed'),
    draftId: idSchema('drf'),
    subject: z.string().max(300),
    /** A `DraftFailureCode`, never a provider message. */
    code: DraftFailureCode,
  }),
  /** No reply by the reminder time: the thread is back in the Inbox. */
  z.object({ kind: z.literal('follow_up'), threadId: idSchema('thr'), subject: z.string() }),
  /** A calendar event reminder (provider reminder times; exactly once per instance and offset). */
  z.object({
    kind: z.literal('event_reminder'),
    eventId: idSchema('cev'),
    instanceKey: InstanceKey,
    summary: z.string().max(300),
    startsAt: z.iso.datetime({ offset: true }),
    /** The instance's start date in the user's calendar time zone (the day a click opens). */
    date: z.iso.date().optional(),
    joinUrl: z.url({ protocol: /^https$/ }).optional(),
  }),
  /** A provider rejected a calendar change; it was reverted (a failed create removed the event). */
  z.object({
    kind: z.literal('calendar_write_failed'),
    eventId: idSchema('cev'),
    summary: z.string().max(300),
    /** A `CalendarErrorCode` or a ProviderError code, never a provider message. */
    code: z.string().max(64),
  }),
  /**
   * AI stopped labeling (a daily ceiling, a provider auth or reachability failure, or a reason a
   * provider source gave when it refused calls).
   */
  z.object({ kind: z.literal('ai_paused'), reason: AiPauseReason }),
  /** A daily brief or a meeting-prep note is ready. */
  z.object({ kind: z.literal('ai_brief'), briefId: idSchema('brf') }),
  /** A run waits for the user's approval of a tool call. */
  z.object({ kind: z.literal('ai_approval'), runId: idSchema('run') }),
  /** Suggest-mode automations proposed actions. */
  z.object({ kind: z.literal('ai_proposals'), count: z.number().int().positive() }),
  /** An automation hit its hourly action cap and was paused until the user resumes it. */
  z.object({
    kind: z.literal('automation_paused'),
    ruleId: idSchema('rul'),
    reason: AutomationPauseReason,
  }),
  /**
   * An automation's `notify` step about a thread, a run-skill step delivered as a notification
   * (no thread), or an `actions` skill's `notify` (no rule outside automations). `text` is plain
   * text (the step's text, the message subject, or the skill's output), never rendered as HTML.
   */
  z.object({
    kind: z.literal('ai_notify'),
    ruleId: idSchema('rul').nullable(),
    mailboxId: idSchema('mbx').nullable(),
    threadId: idSchema('thr').nullable(),
    text: z.string().max(300),
  }),
  /** A webhook endpoint failed three deliveries in a row and is marked `failing`. */
  z.object({ kind: z.literal('webhook_failing'), endpointId: idSchema('awh') }),
  /** Memories or a writing style were proposed and wait for the user. */
  z.object({ kind: z.literal('ai_memories'), count: z.number().int().positive() }),
]);
export type BuiltInNotificationData = z.infer<typeof BuiltInNotificationData>;

/**
 * The name of a kind a module adds: lowercase snake_case segments joined by dots
 * (`reports.ready`). Built-in kinds have no dot, so the two never collide, and narrowing on a
 * built-in kind leaves the extension member out.
 */
export type ExtensionNotificationKind = `${string}.${string}`;
export const EXTENSION_NOTIFICATION_KIND_FORMAT = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
export const ExtensionNotificationKind = z.custom<ExtensionNotificationKind>(
  (value) => typeof value === 'string' && EXTENSION_NOTIFICATION_KIND_FORMAT.test(value),
  { message: 'Expected a dotted notification kind' },
);

/**
 * A kind a module adds, with data of its own. A client shows it only with text registered for
 * the kind (an app extension's `texts.notifications`), else leaves it out. A `threadId` in the
 * data ties the row to that thread: it is cleared when the thread is read or archived.
 */
export const ExtensionNotificationData = z.looseObject({ kind: ExtensionNotificationKind });
export type ExtensionNotificationData = z.infer<typeof ExtensionNotificationData>;

export const NotificationData = z.union([BuiltInNotificationData, ExtensionNotificationData]);
export type NotificationData = z.infer<typeof NotificationData>;

/** Any notification kind: a built-in kind or an extension kind. */
export const NotificationKind = z.union([
  z.enum(
    BuiltInNotificationData.options.map((option) => option.shape.kind.value) as [
      BuiltInNotificationData['kind'],
      ...BuiltInNotificationData['kind'][],
    ],
  ),
  ExtensionNotificationKind,
]);
export type NotificationKind = z.infer<typeof NotificationKind>;

export const Notification = z.object({
  id: idSchema('ntf'),
  userId: idSchema('usr'),
  data: NotificationData,
  /** Device that claimed the row for an OS notification; null while unclaimed. */
  claimedBy: z.string().nullable(),
  dismissedAt: z.string().nullable(),
  createdAt: z.string(),
  revision: z.number().int().nonnegative(),
});
export type Notification = z.infer<typeof Notification>;

/** Stable per device and install (not a user identifier); at most 64 characters. */
export const DeviceId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

/**
 * First claim wins. Result: the ids this device won. `active`: the user gave input on this device
 * in the last two minutes (`ACTIVE_INPUT_WINDOW_SECONDS`); a row claimed by an active client is
 * not pushed to the person's other clients. Omitted: `false`, so they still notify.
 */
export const ClaimNotificationsPayload = z.strictObject({
  ids: z.array(idSchema('ntf')).min(1).max(50),
  deviceId: DeviceId,
  active: z.boolean().default(false),
});
export const ClaimNotificationsResult = z.object({ claimed: z.array(idSchema('ntf')) });

export const DismissNotificationsPayload = z.strictObject({
  ids: z.array(idSchema('ntf')).min(1).max(200),
});
