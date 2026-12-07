// SPDX-License-Identifier: AGPL-3.0-only

// Messages between the main process and the utility process on the utility's parent port.
// Ports travel alongside a message in `event.ports`.

export interface UtilityInit {
  kind: 'init';
  /** PGlite data directory. */
  dataDir: string;
  /** Serve test diagnostics on the debug port (end-to-end tests only). */
  diagnostics: boolean;
  /** Whether the main process can protect secrets (safeStorage), probed once at startup. */
  secrets: { available: true } | { available: false; reason: 'unavailable' | 'no-keyring' };
  /**
   * Start with background work paused: only the job kinds that run while paused (sends, and the
   * ones `UtilityOptions.runWhilePaused` names) run until main resumes it on the control port.
   * True only when a backend provider launches the built-in server paused (`BuiltInStart`,
   * `DesktopHost.builtIn.launch`); false by default.
   */
  paused?: boolean;
  // ports: [secrets, blobs, control, debug?]
}

/** A renderer connected. ports: [requests, events]. */
export interface UtilityConnect {
  kind: 'connect';
  clientId: number;
  /**
   * Main's own connection. A page's connection only reads while background work is paused.
   */
  main?: boolean;
}

export interface UtilityDisconnect {
  kind: 'disconnect';
  clientId: number;
}

export interface UtilityShutdown {
  kind: 'shutdown';
}

export type ToUtility = UtilityInit | UtilityConnect | UtilityDisconnect | UtilityShutdown;

/** A damaged database was rebuilt at this start (shown to the user once). */
export interface RecoveryNotice {
  recoveredAt: string;
  /** The damaged data directory, kept aside; the user may remove it. */
  corruptDataDir: string;
  /** Whether a local-data backup was restored. */
  backupRestored: boolean;
}

export type FromUtility =
  | {
      kind: 'ready';
      firstRun: boolean;
      secretsAvailable: boolean;
      recovery?: RecoveryNotice;
    }
  /** Shutdown progress: the main process extends its kill timer on each step. */
  | { kind: 'stopping'; step: string }
  | { kind: 'boot-failed'; message: string }
  | { kind: 'closed' };
