// SPDX-License-Identifier: AGPL-3.0-only

// Main process: windows, the `cophrase://` scheme, the safeStorage secrets bridge, the desktop
// OAuth bridge, and the backend that answers the windows (main/backend.ts): the built-in server
// in its utility process unless the options start another (`DesktopOptions`, main/host.ts). The
// app opens no TCP port, except the single-use 127.0.0.1 loopback listener during a browser
// sign-in (main/loopback.ts). Local MCP clients reach it over an owner-only socket in its data
// folder (main/mcp-bridge.ts), through `CoPhrase --mcp` (main/mcp-launcher.ts). Files in the data
// folder that the app does not know are left alone.
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  MessageChannelMain,
  nativeTheme,
  Notification,
  shell,
  type WebContents,
} from 'electron';
import type { ShownNotification } from '@cophrase/client';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  APP_ORIGIN,
  IPC_CALL,
  IPC_CONNECT,
  IPC_EVENT,
  IPC_LINK_OAUTH,
  IPC_MCP_LIST,
  IPC_MCP_REVOKE,
  IPC_OPEN_AI_DOCK,
  IPC_OPEN_SETTINGS,
  IPC_OPEN_BRIEF,
  IPC_OPEN_EVENT,
  IPC_OPEN_THREAD,
  IPC_PORTS,
  NO_ONBOARDING_ARG,
} from '../shared/channels.ts';
import type { RecoveryNotice } from '../shared/control.ts';
import { fromMessagePortMain } from '../shared/ports.ts';
import {
  embeddedBackend,
  type Backend,
  type EmbeddedBackend,
  type LinkRequest,
  type LinkResult,
} from './backend.ts';
import { calendarPendingWork } from './calendar-pending.ts';
import { callDispatcher } from './calls.ts';
import { createDataHold, dataHoldNotice, type DataHold } from './data-hold.ts';
import { startEmbeddedServer, type EmbeddedServer } from './embedded-server.ts';
import type { BuiltInServer, BuiltInStart, DesktopHost, DesktopOptions, TestHook } from './host.ts';
import { LOCAL_MCP_CLIENT_ID, startMcpBridge, type McpBridge } from './mcp-bridge.ts';
import { isMcpLaunch, MCP_FLAG, runMcpLauncher } from './mcp-launcher.ts';
import { installApplicationMenu } from './menu.ts';
import { startDesktopNotifier, type DesktopNotifier } from './notifications.ts';
import {
  createPortRequester,
  isAuthorizeUrl,
  OAuthLinkError,
  runDesktopOAuth,
} from './oauth-bridge.ts';
import { handleScheme, registerSchemePrivileges } from './protocol.ts';
import {
  createQuitGuard,
  quitWarningText,
  registerPendingWork,
  type QuitGuard,
} from './quit-guard.ts';
import { removeCorruptCopy, showRecoveryNotice } from './recovery-notice.ts';
import { probeSecretStorage, type SecretStorageStatus } from './secrets-bridge.ts';
import { installSecurityPolicy, isAppSender, openAuthorizeUrl } from './security.ts';
import { windowBackground, windowChromeOptions } from './window-chrome.ts';

export type { Backend, LinkRequest, LinkResult, NotifierSource } from './backend.ts';
export type { CallContext, DesktopCall } from './calls.ts';
export type { DataHold } from './data-hold.ts';
export type {
  BackendProvider,
  BuiltInServer,
  BuiltInStart,
  DesktopHost,
  DesktopOptions,
  TestHook,
} from './host.ts';
export type { PendingWork, PendingWorkSource, QuitRequest } from './quit-guard.ts';
export type { SecretStorageStatus } from './secrets-bridge.ts';

/** A started built-in server as the app holds it. */
interface BuiltIn extends BuiltInServer {
  readonly server: EmbeddedServer;
  readonly backend: EmbeddedBackend;
}

let started = false;

/** How long a quit waits for a backend switch in progress before it stops what is running. */
const QUIT_SWITCH_WAIT_MS = 10_000;

/**
 * Starts the main process. Call it once, synchronously from the app's main module: the scheme
 * privileges and the single-instance lock must be in place before the app is ready.
 */
export function startDesktop(options: DesktopOptions = {}): void {
  if (started) throw new Error('startDesktop runs once');
  started = true;

  /**
   * Test mode (end-to-end tests): a chosen userData directory, the mock keychain and test
   * diagnostics. Release packages cannot enter it: it needs a build made with
   * `COPHRASE_E2E_PACKAGE=1` (a compile-time constant) or an unpackaged development run.
   */
  const e2e = process.env.COPHRASE_E2E === '1' && (COPHRASE_E2E_BUILD || !app.isPackaged);
  /** Test windows stay hidden unless a run asks to watch them (`COPHRASE_E2E_HEADED=1`). */
  const hiddenWindows = e2e && process.env.COPHRASE_E2E_HEADED !== '1';
  if (e2e) {
    if (process.env.COPHRASE_USER_DATA_DIR) {
      app.setPath('userData', process.env.COPHRASE_USER_DATA_DIR);
    }
    // safeStorage runs its full pipeline with a test key instead of the login keychain, so
    // tests never touch (or prompt for) the user's real keychain.
    app.commandLine.appendSwitch('use-mock-keychain');
  }

  const devServerUrl = MAIN_WINDOW_VITE_DEV_SERVER_URL;
  const rendererUrl = devServerUrl ?? `${APP_ORIGIN}/`;
  const rendererOrigin = new URL(rendererUrl).origin;
  const isAppUrl = (url: string) => {
    try {
      return new URL(url).origin === rendererOrigin;
    } catch {
      return false;
    }
  };

  /**
   * `CoPhrase --mcp`: an MCP client started this process as its stdio server. It opens no window
   * and starts no server; it forwards calls to the running app (main/mcp-launcher.ts) and quits
   * when the client closes stdin. It never takes the single-instance lock, so it runs beside the
   * app.
   */
  const mcpLaunch = isMcpLaunch(process.argv);
  if (mcpLaunch) {
    app.dock?.hide();
    // Nothing is drawn: no GPU process.
    app.disableHardwareAcceleration();
    runMcpLauncher({
      argv: process.argv,
      userData: app.getPath('userData'),
      home: app.getPath('home'),
      exit: (code) => app.exit(code),
    });
  } else {
    registerSchemePrivileges();
  }

  const primaryInstance = !mcpLaunch && app.requestSingleInstanceLock();
  if (!primaryInstance && !mcpLaunch) app.quit();

  /** The backend answering the windows now (undefined while switching). */
  let backend: Backend | undefined;
  /** The adopted built-in server (it answers the windows while `backend` is its backend). */
  let builtIn: BuiltIn | undefined;
  let secretStorage: SecretStorageStatus | undefined;
  /** Warns before quitting while sends wait (main/quit-guard.ts); set once the backend is ready. */
  let quitGuard: QuitGuard | undefined;
  let quitting = false;
  /** The backend switch in progress (`switchTo`), so a quit waits for it before stopping. */
  let switching: Promise<void> | undefined;
  /** The options' backend provider has started (its `stop` runs at quit). */
  let providerStarted = false;
  let nextClientId = 1;
  const clientIdSource = { next: () => nextClientId++ };
  /** The brand icon of a development run, where the app path is the package directory. */
  const devIconPath = join(app.getAppPath(), 'assets', 'icons', 'cophrase.png');
  /** The backend client id of each renderer, replaced on reload. */
  const clientIds = new Map<WebContents, number>();
  /** Windows whose first page finished loading (each reloads at once after that). */
  const firstLoaded = new WeakSet<WebContents>();

  function createWindow(): BrowserWindow {
    const window = new BrowserWindow({
      width: 1200,
      height: 800,
      minWidth: 720,
      minHeight: 480,
      title: 'CoPhrase',
      show: false,
      ...windowChromeOptions(process.platform, nativeTheme.shouldUseDarkColors),
      // Packaged builds take their icon from the bundle; a development run shows the brand icon.
      ...(app.isPackaged || process.platform === 'darwin' ? {} : { icon: devIconPath }),
      webPreferences: {
        // A hidden test renderer still runs timers and animation frames at full speed.
        ...(hiddenWindows ? { backgroundThrottling: false } : {}),
        preload: join(__dirname, 'preload.cjs'),
        additionalArguments:
          e2e && process.env.COPHRASE_E2E_ONBOARDING !== '1' ? [NO_ONBOARDING_ARG] : [],
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: true,
      },
    });
    const contents = window.webContents;
    // Test windows are never shown (or, when headed, never take focus).
    window.once('ready-to-show', () => {
      if (hiddenWindows) return;
      if (e2e) window.showInactive();
      else window.show();
    });
    const release = () => {
      const clientId = clientIds.get(contents);
      clientIds.delete(contents);
      if (clientId !== undefined) backend?.disconnect(clientId);
    };
    // A new document (load, reload) may connect again; the old one's ports are dropped. Again
    // when it commits: until then the old document still runs, and a connect it sends in between
    // (a navigation that starts during the first load) would otherwise take the new document's
    // place.
    contents.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) release();
    });
    contents.on('did-navigate', release);
    contents.on('render-process-gone', release);
    contents.once('destroyed', release);
    void window.loadURL(rendererUrl);
    window.webContents.once('did-stop-loading', () => firstLoaded.add(window.webContents));
    return window;
  }

  /** A renderer asked for ports: give it a fresh requests and events pair. */
  function onConnect(event: Electron.IpcMainEvent) {
    const contents = event.sender;
    if (!backend || event.senderFrame !== contents.mainFrame || !isAppUrl(event.senderFrame.url)) {
      return;
    }
    // One live client per document: a second connect() from the same page is ignored.
    if (clientIds.has(contents)) return;
    const clientId = nextClientId++;
    clientIds.set(contents, clientId);
    const requests = new MessageChannelMain();
    const events = new MessageChannelMain();
    backend.connect(clientId, requests.port1, events.port1);
    contents.postMessage(IPC_PORTS, null, [requests.port2, events.port2]);
  }

  /** The running desktop sign-in; a new one cancels it (e.g. the user closed the browser tab). */
  let oauthFlow: AbortController | undefined;

  const MAILBOX_ID = /^mbx_[0-9a-z]{26}$/;
  const OAUTH_CLIENT_ID = /^oac_[0-9a-z]{26}$/;

  /**
   * A renderer asked to link a Gmail or Outlook mailbox (or connect a linked one's calendar).
   * The backend links it its own way when it has one; otherwise the flow talks to the built-in
   * server over its own short-lived client connection. Only the mailbox id goes back to the page.
   */
  async function onLinkOAuth(
    event: Electron.IpcMainInvokeEvent,
    provider: unknown,
    options: unknown,
  ): Promise<LinkResult> {
    if (!backend || !isAppSender(event, isAppUrl)) throw new Error('Not allowed');
    if (provider !== 'gmail' && provider !== 'microsoft') {
      return { ok: false, code: 'bad_request', message: 'Unknown provider' };
    }
    const input = (typeof options === 'object' && options !== null ? options : {}) as Record<
      string,
      unknown
    >;
    const hint = input.loginHint;
    const loginHint = typeof hint === 'string' && hint.length <= 320 ? hint : undefined;
    const calendar = input.calendarFor;
    const calendarFor =
      typeof calendar === 'string' && MAILBOX_ID.test(calendar) ? calendar : undefined;
    const own = input.oauthClientId;
    const oauthClientId = typeof own === 'string' && OAUTH_CLIENT_ID.test(own) ? own : undefined;
    const request: LinkRequest = {
      provider,
      ...(loginHint ? { loginHint } : {}),
      ...(calendarFor ? { calendarFor } : {}),
      ...(oauthClientId ? { oauthClientId } : {}),
    };
    if (backend.linkMailbox) {
      try {
        return await backend.linkMailbox(request);
      } catch {
        return { ok: false, code: 'failed', message: 'Sign-in could not start' };
      }
    }
    return linkBuiltIn(request);
  }

  /** Links over the built-in server's own short-lived client connection. */
  async function linkBuiltIn(request: LinkRequest): Promise<LinkResult> {
    const embedded = builtIn?.server;
    if (!embedded) throw new Error('Not allowed');
    oauthFlow?.abort();
    const controller = new AbortController();
    oauthFlow = controller;
    const clientId = nextClientId++;
    const requests = new MessageChannelMain();
    const events = new MessageChannelMain();
    embedded.connect(clientId, requests.port1, events.port1, true);
    // Main reads no server events.
    events.port2.close();
    const requester = createPortRequester(fromMessagePortMain(requests.port2));
    try {
      const { mailboxId } = await runDesktopOAuth({
        provider: request.provider,
        request: requester.request,
        openExternal: (url) => openExternal(url, { authorize: true }),
        signal: controller.signal,
        ...(request.loginHint ? { loginHint: request.loginHint } : {}),
        ...(request.oauthClientId ? { oauthClientId: request.oauthClientId } : {}),
        ...(request.calendarFor
          ? { startPath: `/v1/mail/mailboxes/${request.calendarFor}/oauth/calendar/start` }
          : {}),
      });
      return { ok: true, status: 'linked', mailboxId };
    } catch (error) {
      return error instanceof OAuthLinkError
        ? { ok: false, code: error.code, message: error.message }
        : { ok: false, code: 'failed', message: 'Sign-in failed' };
    } finally {
      if (oauthFlow === controller) oauthFlow = undefined;
      requester.close();
      requests.port2.close();
      embedded.disconnect(clientId);
    }
  }

  /** Notifications of this run under test (never shown natively there). */
  const testNotifications: ShownNotification[] = [];
  /** Native notifications: one per source of the current backend. */
  const notifiers = new Map<string, DesktopNotifier>();
  let stopNotifierSync: (() => void) | undefined;

  function stopNotifiers() {
    stopNotifierSync?.();
    stopNotifierSync = undefined;
    for (const running of notifiers.values()) running.stop();
    notifiers.clear();
  }

  /** A stable id for this install (not a user identifier), for `notification.claim`. */
  function desktopDeviceId(): string {
    const file = join(app.getPath('userData'), 'notifier-device-id');
    try {
      const stored = readFileSync(file, 'utf8').trim();
      if (/^[A-Za-z0-9_-]{8,64}$/.test(stored)) return stored;
    } catch {
      // first run
    }
    const id = `desktop-${randomUUID().replaceAll('-', '')}`;
    try {
      writeFileSync(file, id, { mode: 0o600 });
    } catch {
      // Unwritable profile: a new id per run only risks a duplicate claim attempt.
    }
    return id;
  }

  /**
   * Focuses the app (opening a window when none is left) and sends the page `channel` +
   * `payload`, with the workspace the notification came from as a second argument.
   */
  function focusAndSend(channel: string, payload: unknown, organizationId?: string) {
    let [window] = BrowserWindow.getAllWindows();
    if (!window) window = createWindow();
    if (window.isMinimized()) window.restore();
    if (!hiddenWindows) window.show();
    window.focus();
    if (payload === null) return;
    const send = () => window.webContents.send(channel, payload, organizationId ?? null);
    if (window.webContents.isLoading()) window.webContents.once('did-finish-load', send);
    else send();
  }

  /**
   * Notifications and the quit guard over main's own connection to the current backend (also
   * with windows closed). The quit guard reads the backend's capabilities: a server that sends
   * with the app closed gets no warning about sends. Notifications come from each of the
   * backend's sources (main/backend.ts `notifierSources`), else from the backend itself.
   */
  function startNotifications(current: Backend) {
    quitGuard = createQuitGuard({
      request: current.request,
      // Tests cannot answer native dialogs: they quit (sends resume at the next start).
      confirm: async (pending) => {
        if (e2e) return true;
        const { message, detail } = quitWarningText(pending);
        const { response } = await dialog.showMessageBox({
          type: 'warning',
          message,
          detail,
          buttons: ['Keep CoPhrase Open', 'Quit Anyway'],
          defaultId: 0,
          cancelId: 0,
        });
        return response === 1;
      },
    });
    const notify = (
      request: Backend['request'],
      subscribe: Backend['subscribe'],
      organizationId?: string,
    ): DesktopNotifier =>
      startDesktopNotifier({
        request,
        subscribe,
        ...(organizationId ? { organizationId } : {}),
        Native: Notification,
        open: (threadId, workspace) => focusAndSend(IPC_OPEN_THREAD, threadId, workspace),
        openEvent: (target, workspace) => focusAndSend(IPC_OPEN_EVENT, target, workspace),
        openBrief: (briefId, workspace) => focusAndSend(IPC_OPEN_BRIEF, briefId, workspace),
        openAiDock: (tab, workspace) => focusAndSend(IPC_OPEN_AI_DOCK, tab, workspace),
        deviceId: desktopDeviceId(),
        ...(e2e ? { record: (shown: ShownNotification) => testNotifications.push(shown) } : {}),
      });
    stopNotifiers();
    const sources = current.notifierSources;
    if (!sources) {
      notifiers.set('backend', notify(current.request, current.subscribe));
      return;
    }
    const sync = () => {
      if (backend !== current) return;
      const open = new Map(sources.list().map((source) => [source.id, source]));
      for (const [id, running] of notifiers) {
        if (open.has(id)) continue;
        running.stop();
        notifiers.delete(id);
      }
      for (const [id, source] of open) {
        if (notifiers.has(id)) continue;
        notifiers.set(id, notify(source.request, source.subscribe, source.organizationId));
      }
    };
    stopNotifierSync = sources.onChange(sync);
    sync();
  }

  /** Recovery notices of this run; tests read them instead of a native dialog. */
  const recoveryNotices: RecoveryNotice[] = [];
  /** Built-in server failures of this run; under test they are recorded instead of a modal. */
  const serverFailures: string[] = [];

  /** Shows a fatal error and quits. Tests get stderr and an exit, never a blocking modal. */
  function failAndQuit(title: string, message: string) {
    if (e2e) {
      serverFailures.push(`${title}: ${message}`);
      console.error(`${title}: ${message}`);
    } else {
      dialog.showErrorBox(title, message);
    }
    quitting = true;
    app.quit();
  }

  /** Pages main opened in the system browser under test (never opened there). */
  const testExternalPages: string[] = [];

  /**
   * Opens `url` in the system browser; tests record it instead (they drive the page over HTTP).
   * `authorize`: only a mail provider's consent page.
   */
  async function openExternal(url: string, options: { authorize?: boolean } = {}): Promise<void> {
    if (options.authorize && !isAuthorizeUrl(url)) {
      throw new Error('Refusing to open another page');
    }
    if (e2e) {
      testExternalPages.push(url);
      return;
    }
    if (options.authorize) await openAuthorizeUrl(url);
    else await shell.openExternal(url, { activate: true });
  }

  /** Starts a built-in server on the profile's PGlite data (paused: background work waits). */
  function launchBuiltIn(paused = false): BuiltIn {
    const server = startEmbeddedServer({
      dataDir: join(app.getPath('userData'), 'pglite'),
      diagnostics: e2e,
      secrets: secretStorage!,
      paused,
    });
    const ready = server.ready.then(() => undefined);
    // Whoever needs it awaits `ready`; a failure is reported once adopted (`adoptBuiltIn`).
    ready.catch(() => {});
    return { server, backend: embeddedBackend(server, clientIdSource), ready };
  }

  /** Makes `running` (already launched) the app's built-in server; returns its backend. */
  function adoptBuiltIn(running: BuiltIn): Backend {
    const { server } = running;
    builtIn = running;
    server.onUnexpectedExit((code) => {
      if (quitting || builtIn !== running) return;
      failAndQuit('CoPhrase', `The embedded server stopped unexpectedly (code ${code}).`);
    });
    server.ready.catch((error: unknown) => {
      if (quitting || builtIn !== running) return;
      failAndQuit(
        'CoPhrase could not start',
        error instanceof Error ? error.message : String(error),
      );
    });
    void server.ready.then(
      ({ recovery }) => {
        if (backend !== running.backend) return;
        startNotifications(running.backend);
        if (!recovery) return;
        recoveryNotices.push(recovery);
        // Tests cannot click native dialogs; they read `recoveryNotices` instead.
        if (!e2e) void showRecoveryNotice(recovery, app.getPath('userData'));
      },
      () => {},
    );
    return running.backend;
  }

  /** Makes `next` the backend; the built-in server's notifications start once it is ready. */
  function becomeCurrent(next: Backend) {
    backend = next;
    if (builtIn?.backend !== next) startNotifications(next);
  }

  /** The adopted built-in server, when it answers the windows now. */
  function currentBuiltIn(): BuiltIn | undefined {
    return builtIn && backend === builtIn.backend ? builtIn : undefined;
  }

  /**
   * Stops the current backend and starts `next`; every window reloads onto it. `between` runs
   * with no backend running. A quit meanwhile waits for it (see `before-quit`).
   */
  async function switchTo(next: () => Backend, between?: () => Promise<void>): Promise<void> {
    const run = runSwitch(next, between);
    switching = run;
    try {
      await run;
    } finally {
      if (switching === run) switching = undefined;
    }
  }

  async function runSwitch(next: () => Backend, between?: () => Promise<void>): Promise<void> {
    stopNotifiers();
    quitGuard = undefined;
    oauthFlow?.abort();
    const previous = backend;
    backend = undefined;
    for (const [contents, clientId] of clientIds) {
      previous?.disconnect(clientId);
      clientIds.delete(contents);
    }
    await previous?.stop();
    builtIn = undefined;
    if (quitting) return;
    await between?.();
    // A quit that stopped waiting for this switch: nothing new starts.
    if (quitting) return;
    becomeCurrent(next());
    for (const window of BrowserWindow.getAllWindows()) reloadWhenLoaded(window.webContents);
  }

  /**
   * Reloads a window onto the new backend. One still loading its very first page (the backend
   * switched as the app started) reloads once that load ends: reloading mid-way through the first
   * load can leave the window's frame unusable.
   */
  function reloadWhenLoaded(contents: WebContents) {
    if (contents.isDestroyed()) return;
    if (firstLoaded.has(contents) || !contents.isLoading()) {
      contents.reload();
      return;
    }
    contents.once('did-stop-loading', () => {
      if (!contents.isDestroyed()) contents.reload();
    });
  }

  /** Hooks of end-to-end tests, the options' included (`DesktopHost.testHooks`). */
  const testHooks: Record<string, TestHook> = {};

  /** What the options' backend provider and calls get. */
  function createHost(
    userData: string,
    secrets: SecretStorageStatus,
    dataHold: DesktopHost['dataHold'],
  ): DesktopHost {
    const own = (server: BuiltInServer): BuiltIn => {
      if (!('server' in server)) throw new Error('Not a built-in server of this app');
      return server as BuiltIn;
    };
    return {
      testMode: e2e,
      paths: { userData },
      secrets,
      dataHold,
      current: () => backend,
      switchTo,
      builtIn: {
        launch: (launchOptions) => launchBuiltIn(launchOptions?.paused === true),
        adopt: (server) => adoptBuiltIn(own(server)),
        current: currentBuiltIn,
        control: (server, name, payload) => own(server).server.control.call(name, payload),
        link: linkBuiltIn,
      },
      notify(name, payload) {
        for (const window of BrowserWindow.getAllWindows()) {
          window.webContents.send(IPC_EVENT, name, payload);
        }
      },
      openExternal,
      registerPendingWork,
      quitting: () => quitting,
      ...(e2e
        ? {
            testHooks: {
              register(hooks: Readonly<Record<string, TestHook>>) {
                Object.assign(testHooks, hooks);
              },
            },
          }
        : {}),
    };
  }

  function installTestHooks() {
    // Reached only through the main-process inspector, which release builds disable (fuses).
    const embedded = () => {
      if (!builtIn) throw new Error('The built-in server is not running');
      return builtIn.server;
    };
    Object.assign(testHooks, {
      server: (method: string, params?: unknown) => embedded().diagnostics!.call(method, params),
      serverReady: () => embedded().ready,
      externalPages: () => testExternalPages,
      openWindow: () => createWindow().id,
      recoveryNotices: () => recoveryNotices,
      notifications: () => testNotifications,
      serverFailures: () => serverFailures,
      removeCorruptCopy: (path: string) => removeCorruptCopy(app.getPath('userData'), path),
      answerMcp: (allow: boolean) => {
        testMcpAllow = allow;
      },
      mcpAsks: () => testMcpAsks,
    });
    Object.assign(globalThis, { __cophraseTest: testHooks });
  }

  // -------------------------------------------------------------------------------------------
  // Local MCP clients: `CoPhrase --mcp` launchers reach the app over a local socket.

  /** The local MCP socket, once listening (main/mcp-bridge.ts). */
  let mcpBridge: Promise<McpBridge | undefined> = Promise.resolve(undefined);
  /** Under test the approval dialog is answered by the test (`answerMcp`); it denies by default. */
  let testMcpAllow = false;
  /** Client names the user was asked about under test. */
  const testMcpAsks: string[] = [];

  /**
   * Asks the user in a native dialog whether a new MCP client may use CoPhrase. `shownName` is
   * the name the app gave itself, cleaned and cut (main/mcp-bridge.ts); it is unverified, so it
   * appears only in the detail, labelled as such. The dialog doesn't take focus from what the
   * user is doing: it attaches to a visible window (or stands alone) and the Dock bounces once.
   */
  async function askMcpClient(shownName: string): Promise<boolean> {
    if (e2e) {
      testMcpAsks.push(shownName);
      return testMcpAllow;
    }
    const dialogOptions: Electron.MessageBoxOptions = {
      type: 'question',
      message: 'Allow an app to use your mail through CoPhrase?',
      detail:
        `Name the app gave itself (not verified): ${shownName}\n\n` +
        'It will be able to search and read your mail, triage it (archive, label, star, snooze, ' +
        'mark read) and write reply drafts. It can never send mail. Allow it only if you just set ' +
        'it up yourself. You can remove it at any time in Settings → Apps.',
      buttons: ['Don’t Allow', 'Allow'],
      defaultId: 0,
      cancelId: 0,
    };
    if (process.platform === 'darwin') app.dock?.bounce('informational');
    const window = BrowserWindow.getAllWindows().find((candidate) => candidate.isVisible());
    window?.flashFrame(true);
    const { response } = await (window
      ? dialog.showMessageBox(window, dialogOptions)
      : dialog.showMessageBox(dialogOptions));
    window?.flashFrame(false);
    return response === 1;
  }

  function startMcp() {
    mcpBridge = startMcpBridge({
      dataDir: app.getPath('userData'),
      backend: () => backend,
      ask: askMcpClient,
      onError: (error) => console.error('MCP:', error instanceof Error ? error.message : error),
    }).then(
      (bridge) => {
        if (quitting) return bridge.close().then(() => undefined);
        return bridge;
      },
      (error: unknown) => {
        console.error('MCP: could not listen:', error instanceof Error ? error.message : error);
        return undefined;
      },
    );
  }

  function stopMcp(): Promise<void> {
    return mcpBridge.then((bridge) => bridge?.close()).catch(() => undefined);
  }

  /** What an MCP client runs to start CoPhrase's stdio server. */
  function mcpLauncherCommand(): { command: string; args: string[] } {
    // A development run is Electron with the app's folder as its first argument.
    return {
      command: process.execPath,
      args: app.isPackaged ? [MCP_FLAG] : [app.getAppPath(), MCP_FLAG],
    };
  }

  /** A quit warning is open (a second Quit while it shows is ignored). */
  let confirmingQuit = false;
  /** A quit waits for the backend switch in progress. */
  let awaitingSwitch = false;
  app.on('before-quit', (event) => {
    if (quitting) return;
    if (switching) {
      // Mid-switch there is no backend to stop yet: wait for the switch (bounded), then quit
      // again through the normal path, which stops whatever runs then.
      event.preventDefault();
      if (awaitingSwitch) return;
      awaitingSwitch = true;
      void Promise.race([
        switching.catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, QUIT_SWITCH_WAIT_MS)),
      ]).finally(() => {
        awaitingSwitch = false;
        if (switching) {
          // Still switching: stop what runs (the switch starts nothing new once quitting).
          stopAll(backend);
        } else {
          app.quit();
        }
      });
      return;
    }
    if (!backend && !providerStarted) return;
    event.preventDefault();
    if (confirmingQuit) return;
    const current = backend;
    const stop = () => stopAll(current);
    if (!quitGuard) return stop();
    confirmingQuit = true;
    void quitGuard
      .mayQuit()
      .then((quit) => {
        if (quit) stop();
      })
      .finally(() => {
        confirmingQuit = false;
      });
  });

  /** Stops the backend provider's work, then `current` (if any) and local MCP, then quits. */
  function stopAll(current: Backend | undefined) {
    quitting = true;
    oauthFlow?.abort();
    stopNotifiers();
    // The backend provider's own work stops first (it may still use the backend), then the backend.
    void Promise.resolve()
      .then(() => (providerStarted ? options.backend?.stop?.() : undefined))
      .catch(() => {})
      .then(() => Promise.all([current?.stop(), stopMcp()]))
      .finally(() => app.quit());
  }

  /**
   * The data folder is held by an unfinished operation (main/data-hold.ts): the built-in server
   * must not run on it. Says so and quits; tests get stderr and an exit, never a blocking modal.
   */
  async function refuseHeldData(hold: DataHold, path: string) {
    const { message, detail } = dataHoldNotice(hold, path);
    if (e2e) {
      console.error(`${message}: ${detail}`);
    } else {
      await dialog.showMessageBox({
        type: 'warning',
        title: 'CoPhrase',
        message,
        detail,
        buttons: ['Quit'],
        defaultId: 0,
        cancelId: 0,
      });
    }
    quitting = true;
    app.quit();
  }

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('second-instance', () => {
    const [window] = BrowserWindow.getAllWindows();
    if (!window) return createWindow();
    if (window.isMinimized()) window.restore();
    window.focus();
  });

  void app.whenReady().then(async () => {
    if (mcpLaunch && process.platform === 'darwin') app.setActivationPolicy('accessory');
    if (!primaryInstance) return;
    // Test runs stay in the background on macOS: no Dock icon, no activation.
    if (e2e && process.platform === 'darwin') app.setActivationPolicy('accessory');
    installSecurityPolicy(isAppUrl);
    // A development run would show Electron's icon in the Dock.
    if (!app.isPackaged && !e2e && process.platform === 'darwin') app.dock?.setIcon(devIconPath);
    // The pre-paint background follows the system appearance (main/window-chrome.ts).
    nativeTheme.on('updated', () => {
      const color = windowBackground(nativeTheme.shouldUseDarkColors);
      for (const window of BrowserWindow.getAllWindows()) window.setBackgroundColor(color);
    });
    installApplicationMenu({
      developer: !app.isPackaged,
      newWindow: () => createWindow(),
      openSettings: () => focusAndSend(IPC_OPEN_SETTINGS, true),
    });
    secretStorage = await probeSecretStorage({ testMode: e2e });
    registerPendingWork(calendarPendingWork);
    if (e2e) installTestHooks();
    const dataHold = createDataHold(app.getPath('userData'));
    const host = createHost(app.getPath('userData'), secretStorage, dataHold);
    // Without a provider the built-in server runs on the data folder: not while it is held.
    if (!options.backend) {
      const hold = dataHold.current();
      if (hold) {
        await refuseHeldData(hold, dataHold.path);
        return;
      }
    }
    // The backend provider decides what answers the windows; without one, the built-in server does.
    let first: Backend | BuiltInStart;
    try {
      providerStarted = options.backend !== undefined;
      first = options.backend ? await options.backend.start(host) : { builtIn: {} };
    } catch (error) {
      failAndQuit(
        'CoPhrase could not start',
        error instanceof Error ? error.message : String(error),
      );
      return;
    }
    if ('builtIn' in first) {
      becomeCurrent(adoptBuiltIn(launchBuiltIn(first.builtIn.paused === true)));
    } else {
      becomeCurrent(first);
    }
    startMcp();

    handleScheme({
      blobs: () => backend?.blobs,
      rendererDir: devServerUrl
        ? undefined
        : join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}`),
    });
    ipcMain.on(IPC_CONNECT, onConnect);
    ipcMain.handle(IPC_LINK_OAUTH, onLinkOAuth);
    ipcMain.handle(IPC_MCP_LIST, async (event) => {
      if (!isAppSender(event, isAppUrl)) throw new Error('Not allowed');
      const bridge = await mcpBridge;
      return { clients: bridge ? await bridge.list() : [], launcher: mcpLauncherCommand() };
    });
    ipcMain.handle(IPC_MCP_REVOKE, async (event, id: unknown) => {
      if (!isAppSender(event, isAppUrl)) throw new Error('Not allowed');
      if (typeof id !== 'string' || !LOCAL_MCP_CLIENT_ID.test(id)) return false;
      const bridge = await mcpBridge;
      return bridge ? bridge.revoke(id) : false;
    });
    ipcMain.handle(
      IPC_CALL,
      callDispatcher({
        calls: options.calls?.(host) ?? {},
        allowed: (event) => isAppSender(event, isAppUrl),
        windowOf: (sender) => BrowserWindow.fromWebContents(sender),
      }),
    );
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}
