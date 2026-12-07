// SPDX-License-Identifier: AGPL-3.0-only

// The device side of notifications, shared by web tabs and the desktop main process. The server
// decides what notifies (a `notification` row); each device offers the rows it sees here, and
// shows one only after `notification.claim` gave it to this device (first claim wins). Web tabs
// claim at once when focused and holding the notifier lock; the desktop main process waits 2 s,
// so a focused web tab beats it and one device notifies per row.
import {
  InstanceKey,
  NO_ARCHIVE_FOLDER_CODE,
  type Notification,
  type NotificationData,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';

/** Rows older than this when first seen are history, not news (e.g. after a restart). */
export const NOTIFY_FRESH_MS = 5 * 60_000;
/** The desktop main process claims this long after a row appears. */
export const DESKTOP_CLAIM_DELAY_MS = 2_000;

export interface ShownNotification {
  id: Id<'ntf'>;
  title: string;
  body: string;
  /** The thread a click opens, when there is one. */
  threadId: string | null;
  /**
   * The calendar instance a click opens, when there is one: its instance key (the series id
   * for an occurrence, also a moved one) and the day to show it on (the start date in the
   * user's calendar time zone).
   */
  event?: { instanceKey: string; date: string } | null;
  /** The brief a click opens in Briefs (`/briefs?brief=<id>`), when there is one. */
  brief?: { briefId: string } | null;
  /** The AI dock tab a click opens (approvals waiting, suggestions), when there is one. */
  dock?: AiDockTarget | null;
}

export type AiDockTarget = 'approvals' | 'suggestions';

/** A dock tab from a click payload (desktop IPC), when it is one. */
export function parseDockTarget(value: unknown): AiDockTarget | null {
  return value === 'approvals' || value === 'suggestions' ? value : null;
}

/**
 * The calendar instance a click opens, when the payload is well formed: an instance key by
 * format (the series id for an occurrence, so a moved one does not start with its own row's
 * id) and a plain date.
 */
export function parseEventTarget(value: unknown): { instanceKey: string; date: string } | null {
  const { instanceKey, date } = (value ?? {}) as { instanceKey?: unknown; date?: unknown };
  if (typeof instanceKey !== 'string' || !InstanceKey.safeParse(instanceKey).success) return null;
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  return { instanceKey, date };
}

/** "Starts in 10 min", "Starting now", "Started 3 min ago": the start relative to `now`. */
export function startsText(startsAt: string, now: number): string {
  const minutes = Math.round((Date.parse(startsAt) - now) / 60_000);
  if (Number.isNaN(minutes)) return '';
  if (minutes === 0) return 'Starting now';
  if (minutes < 0) return `Started ${-minutes} min ago`;
  if (minutes < 60) return `Starts in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `Starts in ${hours} h`;
  const days = Math.round(hours / 24);
  return `Starts in ${days} ${days === 1 ? 'day' : 'days'}`;
}

/**
 * Title and body text for a row; with `showContent` off, sender, subject and event title are
 * left out. `now` only matters for reminders, whose body says how soon the event starts. Null
 * for a kind with no built-in text (see `describeNotification` for added texts).
 */
export function notificationText(
  data: NotificationData,
  showContent: boolean,
  now: number = Date.now(),
): Omit<ShownNotification, 'id'> | null {
  switch (data.kind) {
    case 'new_mail':
      return showContent
        ? {
            title: data.senderName || 'New mail',
            body: data.subject || '(no subject)',
            threadId: data.threadId,
          }
        : { title: 'New mail', body: '', threadId: data.threadId };
    case 'check_in':
      return {
        title: 'Check-in',
        body:
          data.count === 1
            ? '1 conversation is waiting'
            : `${data.count} conversations are waiting`,
        threadId: null,
      };
    case 'snooze_wake':
      return {
        title: 'Snoozed mail is back',
        body: showContent ? data.subject || '(no subject)' : '',
        threadId: data.threadId,
      };
    case 'write_failed':
      if (data.code === NO_ARCHIVE_FOLDER_CODE)
        return {
          title: 'Done needs an Archive folder',
          body: 'This mail account has no Archive folder, so nothing was archived. Create a folder named Archive on the mail server; Done works after the next sync.',
          threadId: null,
        };
      return {
        title: 'A change couldn’t be saved',
        body:
          data.count === 1
            ? 'Your mail provider refused it; it was undone.'
            : `Your mail provider refused changes to ${data.count} conversations; they were undone.`,
        threadId: null,
      };
    case 'send_failed':
      return {
        title:
          data.code === 'outcome_unknown' ? 'A message may not have been sent' : 'Sending failed',
        body: showContent ? data.subject || '(no subject)' : '',
        threadId: null,
      };
    case 'follow_up':
      return {
        title: 'No reply yet',
        body: showContent ? data.subject || '(no subject)' : '',
        threadId: data.threadId,
      };
    case 'event_reminder':
      return {
        title: showContent ? data.summary || '(no title)' : 'Upcoming event',
        body: startsText(data.startsAt, now),
        threadId: null,
        event: { instanceKey: data.instanceKey, date: data.date ?? data.startsAt.slice(0, 10) },
      };
    case 'calendar_write_failed':
      return {
        title: 'A calendar change couldn’t be saved',
        body: showContent
          ? `${data.summary || '(no title)'}: your calendar provider refused it; it was undone.`
          : 'Your calendar provider refused it; it was undone.',
        threadId: null,
      };
    // AI notices are short and plain. None carries mail content except `ai_notify`'s text, which
    // is hidden with content previews off.
    case 'ai_paused':
      return {
        title: 'AI is paused',
        body:
          data.reason === 'daily_ceiling'
            ? 'Today’s AI limit was reached. It resumes at midnight.'
            : data.reason === 'provider_auth'
              ? 'Your AI provider didn’t accept its key. Check AI settings, then resume.'
              : data.reason === 'provider_unreachable'
                ? 'Your AI provider can’t be reached. Check AI settings, then resume.'
                : 'Some AI work stopped for now. Check AI settings for more.',
        threadId: null,
      };
    case 'ai_brief':
      return {
        title: 'Your brief is ready',
        body: '',
        threadId: null,
        brief: { briefId: data.briefId },
      };
    case 'ai_approval':
      return {
        title: 'AI needs your approval',
        body: 'Open CoPhrase to review it.',
        threadId: null,
        dock: 'approvals',
      };
    case 'ai_proposals':
      return {
        title: 'AI suggestions',
        body:
          data.count === 1
            ? '1 suggestion is waiting for you'
            : `${data.count} suggestions are waiting for you`,
        threadId: null,
        dock: 'suggestions',
      };
    case 'automation_paused':
      return {
        title: 'An automation was paused',
        body: 'It reached its hourly limit. Resume it in Automations.',
        threadId: null,
      };
    case 'ai_notify':
      return {
        title: data.ruleId ? 'From an automation' : 'From AI',
        body: showContent ? data.text : '',
        threadId: data.threadId ?? null,
      };
    case 'webhook_failing':
      return {
        title: 'A webhook is failing',
        body: 'Its last deliveries failed. Check it in AI settings.',
        threadId: null,
      };
    case 'ai_memories':
      return {
        title: 'AI suggested memories',
        body:
          data.count === 1
            ? '1 suggestion is waiting for your review'
            : `${data.count} suggestions are waiting for your review`,
        threadId: null,
      };
    default:
      return null;
  }
}

export interface NotifierOptions {
  deviceId: string;
  /** Wait before claiming (0 for a focused web tab, `DESKTOP_CLAIM_DELAY_MS` on desktop). */
  delayMs: number;
  claim: (ids: Id<'ntf'>[]) => Promise<Id<'ntf'>[]>;
  show: (notification: ShownNotification) => void;
  /** Checked when the delay ends; false skips the claim (another client may take it). */
  canClaim?: () => boolean;
  /** The user's `notifications.showContent`. */
  showContent?: () => boolean;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  /** Texts added to the built-in ones, such as for notification kinds this build does not know. */
  texts?: ExtraNotificationTexts;
}

/** What a notification shows, apart from its id. */
export type NotificationShape = Omit<ShownNotification, 'id'>;

/** What an added notification text may read besides the row's data. */
export interface NotificationTextContext {
  /** The user's `notifications.showContent`: with it off, leave out senders and subjects. */
  showContent: boolean;
  /** The time the text is for. */
  now: number;
}

/**
 * Texts added to the built-in ones. A kind's text is used only for kinds without built-in text;
 * an AI pause reason's text wins over the built-in text for that reason.
 */
export interface ExtraNotificationTexts {
  /** Text by notification kind. Null leaves the notification out. */
  notifications?:
    | Readonly<
        Record<
          string,
          (data: unknown, context: NotificationTextContext) => NotificationShape | null
        >
      >
    | undefined;
  /** Text for an AI pause reason; `until` is when it resumes, when known. */
  aiPauseReasons?:
    Readonly<Record<string, (until: Date | null) => { title: string; body: string }>> | undefined;
}

/** The notification kinds `notificationText` has text for. */
export const BUILT_IN_NOTIFICATION_KINDS = [
  'new_mail',
  'check_in',
  'snooze_wake',
  'write_failed',
  'send_failed',
  'follow_up',
  'event_reminder',
  'calendar_write_failed',
  'ai_paused',
  'ai_brief',
  'ai_approval',
  'ai_proposals',
  'automation_paused',
  'ai_notify',
  'webhook_failing',
  'ai_memories',
] as const;

const BUILT_IN_KINDS: ReadonlySet<string> = new Set(BUILT_IN_NOTIFICATION_KINDS);

/** Whether this build has text of its own for a notification kind. */
export function isBuiltInNotificationKind(kind: string): boolean {
  return BUILT_IN_KINDS.has(kind);
}

function own<T>(table: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return table && Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * What to show for a row, or null for nothing: a kind this device has no text for, and none
 * added in `extra`, is left out. Built-in kinds read as `notificationText` does, except that an
 * AI pause reason with a text in `extra.aiPauseReasons` reads from it. An added text that throws
 * counts as missing: an unknown kind is left out, a pause reason reads as built-in.
 */
export function describeNotification(
  data: NotificationData,
  showContent: boolean,
  now: number = Date.now(),
  extra?: ExtraNotificationTexts,
): NotificationShape | null {
  const kind: string = data.kind;
  if (!isBuiltInNotificationKind(kind))
    return added(() => own(extra?.notifications, kind)?.(data, { showContent, now })) ?? null;
  if (data.kind === 'ai_paused') {
    const reason = data.reason;
    const pause = added(() => own(extra?.aiPauseReasons, reason)?.(null));
    if (pause) return { title: pause.title, body: pause.body, threadId: null };
  }
  return notificationText(data, showContent, now);
}

let registered: ExtraNotificationTexts = {};

/**
 * Adds texts that every `Notifier` in this process reads after its own `texts` option (which
 * wins for the same key): for a process where no app extension installs texts, such as the
 * desktop main process. Call before the first notifier shows anything; a later call adds to
 * earlier ones.
 */
export function registerNotificationTexts(texts: ExtraNotificationTexts): void {
  registered = {
    notifications: { ...registered.notifications, ...texts.notifications },
    aiPauseReasons: { ...registered.aiPauseReasons, ...texts.aiPauseReasons },
  };
}

/** Clears `registerNotificationTexts`. For tests. */
export function resetNotificationTexts(): void {
  registered = {};
}

function withRegistered(texts: ExtraNotificationTexts | undefined): ExtraNotificationTexts {
  return {
    notifications: { ...registered.notifications, ...texts?.notifications },
    aiPauseReasons: { ...registered.aiPauseReasons, ...texts?.aiPauseReasons },
  };
}

/** What an added text returns; undefined when it throws, so the text falls back as without it. */
function added<T>(text: () => T): T | undefined {
  try {
    return text();
  } catch {
    return undefined;
  }
}

export class Notifier {
  readonly #options: NotifierOptions;
  readonly #seen = new Set<string>();

  constructor(options: NotifierOptions) {
    this.#options = options;
  }

  /** Offers rows seen in the feed; new, unclaimed, undismissed, fresh ones are claimed. */
  offer(rows: readonly Notification[]): void {
    const now = (this.#options.now ?? Date.now)();
    const fresh = rows.filter((row) => {
      if (this.#seen.has(row.id)) return false;
      this.#seen.add(row.id);
      return (
        row.claimedBy === null &&
        row.dismissedAt === null &&
        now - Date.parse(row.createdAt) < NOTIFY_FRESH_MS
      );
    });
    if (fresh.length === 0) return;
    const run = () => void this.#claim(fresh);
    const setTimer = this.#options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    if (this.#options.delayMs <= 0) run();
    else setTimer(run, this.#options.delayMs);
  }

  async #claim(rows: readonly Notification[]): Promise<void> {
    if (this.#options.canClaim && !this.#options.canClaim()) return;
    let won: Id<'ntf'>[];
    try {
      won = await this.#options.claim(rows.map((row) => row.id));
    } catch {
      return;
    }
    const showContent = this.#options.showContent?.() ?? true;
    const now = (this.#options.now ?? Date.now)();
    const mine = new Set<string>(won);
    const texts = withRegistered(this.#options.texts);
    for (const row of rows) {
      if (!mine.has(row.id)) continue;
      const text = describeNotification(row.data, showContent, now, texts);
      if (text) this.#options.show({ id: row.id, ...text });
    }
  }
}
