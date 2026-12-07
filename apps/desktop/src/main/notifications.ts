// SPDX-License-Identifier: AGPL-3.0-only

// Native notifications from the main process, so the desktop app notifies with every window
// closed. Main keeps its own client connection to the embedded server: it reads the user's
// `notification` rows and `notifications` setting from the change feed, offers new rows to the
// shared Notifier, which claims them after 2 s (a focused web tab claims at once, so one device
// notifies per row), and shows the ones it won. A click focuses the app and opens the thread.
// Lock-screen previews follow the operating system's own notification setting; the app's
// "Show sender and subject" setting removes them from the notification entirely.
import { DESKTOP_CLAIM_DELAY_MS, Notifier, type ShownNotification } from '@cophrase/client';
import {
  ChangesResponse,
  NOTIFICATION_COMMANDS,
  Notification as NotificationRow,
  NotificationsSetting,
  SessionResponse,
  SnapshotResponse,
  type ServerEvent,
  type TransportRequest,
  type TransportResponse,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';

export interface NativeNotification {
  on(event: 'click', listener: () => void): unknown;
  show(): void;
}

export interface NativeNotificationClass {
  new (options: { title: string; body: string; silent?: boolean }): NativeNotification;
  isSupported(): boolean;
}

export interface DesktopNotifierOptions {
  request: (request: TransportRequest) => Promise<TransportResponse>;
  /** Server events on main's own connection; returns an unsubscribe function. */
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  /** Electron's `Notification` (a fake in tests). */
  Native: NativeNotificationClass;
  /**
   * The workspace these notifications are read from (a backend may serve several): every click
   * handler gets it, so the app opens what was clicked in that workspace. Absent: one workspace.
   */
  organizationId?: string;
  /** Focuses (or opens) a window and opens the thread, when there is one. */
  open: (threadId: string | null, organizationId?: string) => void;
  /** Focuses (or opens) a window and opens the calendar event a reminder is about. */
  openEvent: (event: { instanceKey: string; date: string }, organizationId?: string) => void;
  /** Focuses (or opens) a window and opens the brief a notification is about (Briefs route). */
  openBrief: (briefId: string, organizationId?: string) => void;
  /** Opens the AI dock on a tab (approvals, suggestions). */
  openAiDock?: (tab: 'approvals' | 'suggestions', organizationId?: string) => void;
  deviceId: string;
  /** Test runs record notifications here instead of showing them. */
  record?: (shown: ShownNotification) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  now?: () => number;
  /** Defaults to `process.platform` (tests pass `linux`). */
  platform?: NodeJS.Platform;
}

/**
 * Text as a native notification shows it: control and bidi-override characters removed,
 * whitespace collapsed, capped; on Linux, where notification servers read the body as markup
 * (libnotify), `&`, `<` and `>` are escaped so a sender's name or subject stays plain text.
 */
export function nativeText(value: string, max: number, platform: NodeJS.Platform): string {
  const plain = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const capped = plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
  if (platform !== 'linux') return capped;
  return capped.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const ENTITIES = 'notification,user_setting';

async function json<T>(
  request: DesktopNotifierOptions['request'],
  path: string,
  parse: (body: unknown) => T,
  init: Partial<TransportRequest> = {},
): Promise<T> {
  const response = await request({ method: 'GET', path, ...init });
  if (response.status !== 200) throw new Error(`status ${response.status}`);
  return parse(response.body);
}

export interface DesktopNotifier {
  /** Reads the feed up to now (also called on every `changes` event). */
  sync(): Promise<void>;
  stop(): void;
}

export function startDesktopNotifier(options: DesktopNotifierOptions): DesktopNotifier {
  let cursor: string | null = null;
  let userId: Id<'usr'> | null = null;
  let settings = NotificationsSetting.parse({});
  let running: Promise<void> | null = null;
  let again = false;
  // Notifications are kept referenced until clicked, or Electron may collect them.
  const live = new Set<NativeNotification>();

  const notifier = new Notifier({
    deviceId: options.deviceId,
    delayMs: DESKTOP_CLAIM_DELAY_MS,
    ...(options.setTimer ? { setTimer: options.setTimer } : {}),
    ...(options.now ? { now: options.now } : {}),
    showContent: () => settings.showContent,
    canClaim: () => settings.enabled,
    claim: async (ids) => {
      const response = await options.request({
        method: 'POST',
        path: '/v1/commands',
        body: {
          id: newId('cmd'),
          type: NOTIFICATION_COMMANDS.claim,
          payload: { ids, deviceId: options.deviceId },
        },
      });
      const body = response.body as { status?: string; result?: { claimed?: Id<'ntf'>[] } };
      return body.status === 'applied' ? (body.result?.claimed ?? []) : [];
    },
    show: (shown) => {
      if (options.record) {
        options.record(shown);
        return;
      }
      if (!options.Native.isSupported()) return;
      const platform = options.platform ?? process.platform;
      const native = new options.Native({
        title: nativeText(shown.title, 100, platform),
        body: nativeText(shown.body, 300, platform),
      });
      live.add(native);
      native.on('click', () => {
        live.delete(native);
        const workspace = options.organizationId;
        if (shown.event) options.openEvent(shown.event, workspace);
        else if (shown.brief) options.openBrief(shown.brief.briefId, workspace);
        else if (shown.dock && options.openAiDock) options.openAiDock(shown.dock, workspace);
        else options.open(shown.threadId, workspace);
      });
      native.show();
    },
  });

  const apply = (entity: string, data: unknown) => {
    if (entity === 'user_setting') {
      const row = data as { key?: string; value?: unknown };
      if (row.key === 'notifications') {
        const parsed = NotificationsSetting.safeParse(row.value ?? {});
        if (parsed.success) settings = parsed.data;
      }
      return null;
    }
    const parsed = NotificationRow.safeParse(data);
    return parsed.success ? parsed.data : null;
  };

  async function bootstrap(): Promise<void> {
    const session = await json(options.request, '/v1/session', (b) => SessionResponse.parse(b));
    userId = session.user.id;
    let watermark: string | null = null;
    for (const entity of ['user_setting', 'notification']) {
      let page: string | undefined;
      do {
        const query = new URLSearchParams({
          entity,
          scopeType: 'user',
          scopeId: userId,
          limit: '500',
        });
        if (page) query.set('cursor', page);
        const snapshot = await json(options.request, `/v1/snapshot?${query}`, (b) =>
          SnapshotResponse.parse(b),
        );
        // Rows that existed before main connected are history: seen, never shown.
        const rows = snapshot.rows.map((row) => apply(entity, row.data)).filter((r) => r !== null);
        notifier.offer(rows.map((row) => ({ ...row, createdAt: new Date(0).toISOString() })));
        if (watermark === null || BigInt(snapshot.watermark) < BigInt(watermark)) {
          watermark = snapshot.watermark;
        }
        page = snapshot.hasMore ? snapshot.cursor : undefined;
      } while (page);
    }
    cursor = watermark ?? '0';
  }

  async function pull(): Promise<void> {
    if (cursor === null) await bootstrap();
    for (;;) {
      const response = await options.request({
        method: 'GET',
        path: `/v1/changes?cursor=${cursor}&entity=${ENTITIES}&limit=500`,
      });
      if (response.status === 410) {
        cursor = null;
        await bootstrap();
        continue;
      }
      if (response.status !== 200) return;
      const page = ChangesResponse.parse(response.body);
      const rows = page.changes
        .filter((change) => change.op === 'upsert' && change.scopeId === userId)
        .map((change) => apply(change.entity, change.data))
        .filter((row) => row !== null);
      notifier.offer(rows);
      cursor = page.cursor;
      if (!page.hasMore) return;
    }
  }

  function sync(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        await pull().catch(() => {});
      } while (again);
    })().finally(() => {
      running = null;
    });
    return running;
  }

  const unsubscribe = options.subscribe((event) => {
    if (event.type === 'changes') void sync();
  });
  void sync();
  return {
    sync,
    stop() {
      unsubscribe();
      live.clear();
    },
  };
}
