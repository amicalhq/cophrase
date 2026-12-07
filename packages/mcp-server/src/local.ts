// SPDX-License-Identifier: AGPL-3.0-only

// The desktop app's local bridge: MCP clients start a stdio server (the desktop app with `--mcp`),
// which reaches the running app over a local socket. No TCP port.
//
// Who is on each end:
// - The endpoint is owner-only and never in a shared folder: a unix socket in the app's data
//   folder (`<dataDir>/mcp`, 0700, socket 0600), or, when that path is too long for a socket, in
//   the user's own runtime folder (`XDG_RUNTIME_DIR` on Linux, the per-user temp folder on macOS).
//   Both sides check the folder and socket with `lstat` (owned by this user, not symlinks, no
//   group or other access) and refuse otherwise. On Windows it is a named pipe whose name holds a
//   per-user secret, created as the first instance (a squatter makes it fail).
// - The app proves itself before a client sends anything secret: the client sends a random
//   challenge and the app answers with an HMAC under the app secret (`<dataDir>/mcp/app.key`,
//   owner-only), which only this user's app can read.
// - The client then says hello with its name and, once approved, the token the app issued it. A
//   name alone proves nothing (any local program can claim one): an unknown client is asked about
//   in the app, and only an approval issues a token. The app keeps tokens only as SHA-256 digests.
//
// Frames are newline-delimited JSON, version 1:
//   client → app: { v, type: 'challenge', nonce }
//   app → client: { v, type: 'proof', proof }      (HMAC-SHA256(secret, PROOF_LABEL + nonce))
//   client → app: { v, type: 'hello', client: { name }, token? }
//   app → client: { v, type: 'welcome', clientId, token? } (token: issued just now, keep it)
//                 { v, type: 'refused', reason, message }
//   client → app: { v, type: 'call', id, name, arguments }
//   app → client: { v, type: 'result', id, outcome }
//   app → client: { v, type: 'revoked' } (then the app closes the connection)
import { MCP_APP_NOT_RUNNING, McpToolOutcome, isMcpToolName } from '@cophrase/contracts';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { McpToolBackend } from './server.ts';

export const LOCAL_PROTOCOL_VERSION = 1;

/** A frame larger than this closes the connection (a tool input is far smaller). */
export const MAX_FRAME_BYTES = 1024 * 1024;

/** Bound into every proof, so the HMAC is used for nothing else. */
const PROOF_LABEL = 'cophrase-mcp-app-proof:v1:';
const PIPE_LABEL = 'cophrase-mcp-pipe:v1';

const ClientName = z.string().trim().min(1).max(200);
const Nonce = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const Challenge = z.strictObject({
  v: z.literal(LOCAL_PROTOCOL_VERSION),
  type: z.literal('challenge'),
  nonce: Nonce,
});
const Hello = z.strictObject({
  v: z.literal(LOCAL_PROTOCOL_VERSION),
  type: z.literal('hello'),
  client: z.strictObject({ name: ClientName }),
  token: z.string().min(1).max(200).optional(),
});
const Call = z.strictObject({
  v: z.literal(LOCAL_PROTOCOL_VERSION),
  type: z.literal('call'),
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(64),
  arguments: z.unknown().optional(),
});
const AppFrame = z.discriminatedUnion('type', [
  z.object({ type: z.literal('proof'), proof: z.string() }),
  z.object({
    type: z.literal('welcome'),
    clientId: z.string(),
    token: z.string().optional(),
  }),
  z.object({ type: z.literal('refused'), reason: z.string(), message: z.string() }),
  z.object({ type: z.literal('result'), id: z.string(), outcome: McpToolOutcome }),
  z.object({ type: z.literal('revoked') }),
]);

/** A local client the user approved. */
export interface LocalMcpClient {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

// ---------------------------------------------------------------------------------------------
// The endpoint

/** The endpoint is missing, insecure or not ours: never connect or listen there. */
export class LocalEndpointError extends Error {
  readonly code: 'missing' | 'insecure';
  constructor(message: string, code: 'missing' | 'insecure') {
    super(message);
    this.name = 'LocalEndpointError';
    this.code = code;
  }
}

export interface LocalEndpoint {
  /** The socket path, or the named pipe on Windows. */
  path: string;
  /** The app secret (32 bytes) the app proves itself with. */
  secret: Buffer;
}

export interface EndpointEnvironment {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  /** The current user's uid (tests); default `process.getuid()`. */
  uid?: number;
}

/** Unix socket paths are limited to about 104 bytes. */
const MAX_SOCKET_PATH = 100;

const SECRET_FILE = 'app.key';

/** The folder holding the app secret and, when it fits, the socket. */
export function localMcpFolder(dataDir: string): string {
  return join(dataDir, 'mcp');
}

/**
 * Where the socket lives: in the data folder when the path fits, else in the user's own runtime
 * folder (Linux `XDG_RUNTIME_DIR`, the per-user temp folder on macOS). Never a shared folder:
 * without one of those it fails.
 */
export function localSocketPath(dataDir: string, environment: EndpointEnvironment = {}): string {
  const platform = environment.platform ?? process.platform;
  const env = environment.env ?? process.env;
  const preferred = join(localMcpFolder(dataDir), 'mcp.sock');
  if (Buffer.byteLength(preferred) <= MAX_SOCKET_PATH) return preferred;
  const digest = createHash('sha256').update(dataDir).digest('hex').slice(0, 16);
  // macOS: `tmpdir()` is the per-user `/var/folders/.../T` (mode 0700, the user's own).
  const runtime =
    platform === 'linux' ? env.XDG_RUNTIME_DIR : platform === 'darwin' ? tmpdir() : undefined;
  if (!runtime) {
    throw new LocalEndpointError(
      'The data folder path is too long for a local socket and there is no private runtime folder',
      'insecure',
    );
  }
  const fallback = join(runtime, `cophrase-mcp-${digest}`, 'mcp.sock');
  if (Buffer.byteLength(fallback) > MAX_SOCKET_PATH) {
    throw new LocalEndpointError('No local socket path fits', 'insecure');
  }
  return fallback;
}

function currentUid(environment: EndpointEnvironment): number | undefined {
  return environment.uid ?? process.getuid?.();
}

/** Refuses a path that is a symlink, someone else's, or open to group or others. */
async function assertPrivate(
  path: string,
  kind: 'directory' | 'file' | 'socket',
  environment: EndpointEnvironment,
): Promise<void> {
  const platform = environment.platform ?? process.platform;
  let info;
  try {
    info = await lstat(path);
  } catch {
    throw new LocalEndpointError(`${path} is missing`, 'missing');
  }
  if (info.isSymbolicLink()) throw new LocalEndpointError(`${path} is a symlink`, 'insecure');
  const rightKind =
    kind === 'directory' ? info.isDirectory() : kind === 'file' ? info.isFile() : info.isSocket();
  if (!rightKind) throw new LocalEndpointError(`${path} is not a ${kind}`, 'insecure');
  // Windows has no POSIX owner or mode: the user's profile folder is private by its ACL.
  if (platform === 'win32') return;
  const uid = currentUid(environment);
  if (uid !== undefined && info.uid !== uid) {
    throw new LocalEndpointError(`${path} belongs to another user`, 'insecure');
  }
  if ((info.mode & 0o077) !== 0) {
    throw new LocalEndpointError(`${path} is open to other users`, 'insecure');
  }
}

/** Creates (0700) and checks a private folder. */
async function privateFolder(path: string, environment: EndpointEnvironment): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await assertPrivate(path, 'directory', environment);
}

function pipeName(secret: Buffer): string {
  const tag = createHmac('sha256', secret).update(PIPE_LABEL).digest('hex').slice(0, 32);
  return `\\\\.\\pipe\\cophrase-mcp-${tag}`;
}

async function readSecret(file: string, environment: EndpointEnvironment): Promise<Buffer> {
  await assertPrivate(file, 'file', environment);
  const text = (await readFile(file, 'utf8')).trim();
  if (!/^[0-9a-f]{64}$/.test(text)) throw new LocalEndpointError('Bad app secret', 'insecure');
  return Buffer.from(text, 'hex');
}

/**
 * The app's side: creates the private folder and the app secret (once), and checks them. The
 * socket's own folder is created and checked too.
 */
export async function prepareLocalEndpoint(
  dataDir: string,
  environment: EndpointEnvironment = {},
): Promise<LocalEndpoint> {
  const platform = environment.platform ?? process.platform;
  const folder = localMcpFolder(dataDir);
  await privateFolder(folder, environment);
  const file = join(folder, SECRET_FILE);
  try {
    // `wx`: never follows or overwrites an existing file.
    const handle = await open(file, 'wx', 0o600);
    await handle.writeFile(`${randomBytes(32).toString('hex')}\n`);
    await handle.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const secret = await readSecret(file, environment);
  if (platform === 'win32') return { path: pipeName(secret), secret };
  const path = localSocketPath(dataDir, environment);
  await privateFolder(dirname(path), environment);
  return { path, secret };
}

/**
 * The launcher's side: reads and checks what the app prepared. `missing` when the app never
 * prepared it (not running); `insecure` when anything is off.
 */
export async function resolveLocalEndpoint(
  dataDir: string,
  environment: EndpointEnvironment = {},
): Promise<LocalEndpoint> {
  const platform = environment.platform ?? process.platform;
  const folder = localMcpFolder(dataDir);
  await assertPrivate(folder, 'directory', environment);
  const secret = await readSecret(join(folder, SECRET_FILE), environment);
  if (platform === 'win32') return { path: pipeName(secret), secret };
  const path = localSocketPath(dataDir, environment);
  await assertPrivate(dirname(path), 'directory', environment);
  await assertPrivate(path, 'socket', environment);
  return { path, secret };
}

function proofOf(secret: Buffer, nonce: string): string {
  return createHmac('sha256', secret).update(`${PROOF_LABEL}${nonce}`).digest('base64url');
}

function proofMatches(secret: Buffer, nonce: string, proof: string): boolean {
  const expected = Buffer.from(proofOf(secret, nonce));
  const given = Buffer.from(proof);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// ---------------------------------------------------------------------------------------------
// Framing

function frameReader(socket: Socket, onFrame: (frame: unknown) => void, onBad: () => void) {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES && !buffer.includes('\n')) {
      onBad();
      return;
    }
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          onBad();
          return;
        }
        onFrame(parsed);
      }
      newline = buffer.indexOf('\n');
    }
  });
}

function send(socket: Socket, frame: Record<string, unknown>): void {
  if (socket.destroyed || !socket.writable) return;
  socket.write(`${JSON.stringify({ v: LOCAL_PROTOCOL_VERSION, ...frame })}\n`);
}

// ---------------------------------------------------------------------------------------------
// The app's side

export interface LocalClientRegistry {
  /** The approved client holding this token, or null. */
  verify(token: string): Promise<LocalMcpClient | null>;
  /** Approves a new client: its record and its token (returned once). */
  approve(name: string): Promise<{ client: LocalMcpClient; token: string }>;
  /** Records a use (at most once a minute is enough). */
  touch(id: string): Promise<void>;
  /** Whether the client is still approved (checked on every call). */
  has(id: string): Promise<boolean>;
}

export interface LocalMcpServerOptions extends EndpointEnvironment {
  /** The app's data folder (the endpoint and its secret live under `<dataDir>/mcp`). */
  dataDir: string;
  registry: LocalClientRegistry;
  /**
   * Asks the user whether `name` may use CoPhrase (a native dialog in the app). Resolves true to
   * approve. Asked at most once at a time; other unknown clients wait their turn.
   */
  ask: (name: string) => Promise<boolean>;
  /** Runs an approved client's tool call (forwarded to the embedded server as the local user). */
  call: (client: LocalMcpClient, name: string, input: unknown) => Promise<McpToolOutcome>;
  /** A reason when calls can't be served now (the host decides when), else null. */
  unavailable?: () => string | null;
  onError?: (error: unknown) => void;
}

export interface LocalMcpServer {
  /** Where it listens. */
  readonly path: string;
  /** Ends the open connections of these clients at once (revoked in Settings). */
  disconnect(clientIds: readonly string[]): void;
  close(): Promise<void>;
}

/** Listens on the owner-only endpoint and serves approved clients' calls. */
export async function startLocalMcpServer(options: LocalMcpServerOptions): Promise<LocalMcpServer> {
  const endpoint = await prepareLocalEndpoint(options.dataDir, options);
  const { path, secret } = endpoint;
  const isPipe = (options.platform ?? process.platform) === 'win32';
  if (!isPipe) {
    // A socket left by a crashed app (ours, in our private folder) is removed; anything else
    // in its place means someone else is there: fail closed.
    try {
      await assertPrivate(path, 'socket', options);
      await rm(path, { force: true });
    } catch (error) {
      if (!(error instanceof LocalEndpointError) || error.code !== 'missing') throw error;
    }
  }
  const connections = new Map<Socket, string | null>();
  // Clients revoked while this app runs: refused at once, whatever is in flight.
  const revoked = new Set<string>();
  // One question at a time, so a burst of hellos can't stack dialogs.
  let asking: Promise<unknown> = Promise.resolve();
  const askInTurn = (name: string) => {
    const answer = asking.then(() => options.ask(name));
    asking = answer.catch(() => undefined);
    return answer;
  };

  const server: Server = createServer((socket) => {
    connections.set(socket, null);
    let client: LocalMcpClient | null = null;
    let stage: 'challenge' | 'hello' | 'pending' | 'ready' = 'challenge';
    const fail = () => socket.destroy();
    socket.on('error', () => undefined);
    socket.on('close', () => connections.delete(socket));
    frameReader(
      socket,
      (raw) => {
        if (stage === 'challenge') {
          const challenge = Challenge.safeParse(raw);
          if (!challenge.success) return fail();
          stage = 'hello';
          send(socket, { type: 'proof', proof: proofOf(secret, challenge.data.nonce) });
          return;
        }
        if (stage === 'hello') {
          stage = 'pending';
          const hello = Hello.safeParse(raw);
          if (!hello.success) {
            send(socket, { type: 'refused', reason: 'bad_request', message: 'Bad hello' });
            socket.end();
            return;
          }
          void (async () => {
            const verified = hello.data.token
              ? await options.registry.verify(hello.data.token)
              : null;
            // Revoked between the lookup and now: as unknown.
            const known = verified && !revoked.has(verified.id) ? verified : null;
            if (known) {
              client = known;
              connections.set(socket, known.id);
              stage = 'ready';
              await options.registry.touch(known.id).catch(() => undefined);
              send(socket, { type: 'welcome', clientId: known.id });
              return;
            }
            // Unknown or revoked: only the user can let it in.
            const allowed = await askInTurn(hello.data.client.name).catch(() => false);
            if (socket.destroyed) return;
            if (!allowed) {
              send(socket, {
                type: 'refused',
                reason: 'denied',
                message: 'CoPhrase didn’t allow this app. Approve it in CoPhrase to use your mail.',
              });
              socket.end();
              return;
            }
            const approved = await options.registry.approve(hello.data.client.name);
            client = approved.client;
            connections.set(socket, approved.client.id);
            stage = 'ready';
            send(socket, { type: 'welcome', clientId: approved.client.id, token: approved.token });
          })().catch((error: unknown) => {
            options.onError?.(error);
            fail();
          });
          return;
        }
        const call = Call.safeParse(raw);
        if (stage !== 'ready' || !call.success || !client) return fail();
        const caller = client;
        const { id, name } = call.data;
        void (async () => {
          if (revoked.has(caller.id) || !(await options.registry.has(caller.id))) {
            revoked.add(caller.id);
            send(socket, { type: 'revoked' });
            socket.end();
            socket.destroy();
            return;
          }
          const reason = options.unavailable?.() ?? null;
          const outcome: McpToolOutcome = reason
            ? { status: 'refused', code: 'unavailable', message: reason }
            : isMcpToolName(name)
              ? await options.call(caller, name, call.data.arguments ?? {})
              : { status: 'refused', code: 'unknown_tool', message: 'No such tool' };
          send(socket, { type: 'result', id, outcome });
        })().catch((error: unknown) => {
          options.onError?.(error);
          send(socket, {
            type: 'result',
            id,
            outcome: {
              status: 'refused',
              code: 'internal',
              message: 'CoPhrase could not run this.',
            },
          });
        });
      },
      fail,
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // A named pipe is created as the first instance: an existing one (a squatter) fails here.
    server.listen({ path, readableAll: false, writableAll: false }, () => {
      server.off('error', reject);
      resolve();
    });
  });
  if (!isPipe) {
    await chmod(path, 0o600);
    await assertPrivate(path, 'socket', options);
  }
  return {
    path,
    disconnect(clientIds) {
      for (const id of clientIds) revoked.add(id);
      const ended = new Set(clientIds);
      for (const [socket, id] of connections) {
        if (id !== null && ended.has(id)) {
          send(socket, { type: 'revoked' });
          socket.end();
          socket.destroy();
        }
      }
    },
    async close() {
      for (const socket of connections.keys()) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (!isPipe) await rm(path, { force: true });
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The approved clients, kept by the app (a JSON file, owner-only, digests only)

const StoredClients = z.object({
  v: z.literal(1),
  clients: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      tokenHash: z.string(),
      createdAt: z.string(),
      lastUsedAt: z.string().nullable(),
    }),
  ),
});
type StoredClients = z.infer<typeof StoredClients>;

const digest = (token: string) => createHash('sha256').update(token).digest('hex');

/** Approved local clients in `file`; `now` for tests. */
export function fileClientRegistry(
  file: string,
  now: () => Date = () => new Date(),
): LocalClientRegistry & {
  list(): Promise<LocalMcpClient[]>;
  revoke(id: string): Promise<boolean>;
} {
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn);
    queue = run.catch(() => undefined);
    return run;
  };
  const load = async (): Promise<StoredClients> => {
    try {
      return StoredClients.parse(JSON.parse(await readFile(file, 'utf8')));
    } catch {
      return { v: 1, clients: [] };
    }
  };
  const save = async (value: StoredClients) => {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
    await rename(temp, file);
  };
  const publicOf = (entry: StoredClients['clients'][number]): LocalMcpClient => ({
    id: entry.id,
    name: entry.name,
    createdAt: entry.createdAt,
    lastUsedAt: entry.lastUsedAt,
  });
  return {
    // Through the same queue as approve and revoke, so a revoke is never half seen.
    verify: (token) =>
      exclusive(async () => {
        const hash = Buffer.from(digest(token), 'hex');
        const stored = await load();
        const match = stored.clients.find((entry) => {
          const candidate = Buffer.from(entry.tokenHash, 'hex');
          return candidate.length === hash.length && timingSafeEqual(candidate, hash);
        });
        return match ? publicOf(match) : null;
      }),
    has: (id) => exclusive(async () => (await load()).clients.some((client) => client.id === id)),
    approve: (name) =>
      exclusive(async () => {
        const stored = await load();
        const token = randomBytes(32).toString('base64url');
        const entry = {
          id: `mcl_${randomBytes(12).toString('hex')}`,
          name: ClientName.parse(name),
          tokenHash: digest(token),
          createdAt: now().toISOString(),
          lastUsedAt: now().toISOString(),
        };
        await save({ v: 1, clients: [...stored.clients, entry] });
        return { client: publicOf(entry), token };
      }),
    touch: (id) =>
      exclusive(async () => {
        const stored = await load();
        const entry = stored.clients.find((client) => client.id === id);
        if (!entry) return;
        const at = now();
        if (entry.lastUsedAt && at.getTime() - Date.parse(entry.lastUsedAt) < 60_000) return;
        entry.lastUsedAt = at.toISOString();
        await save(stored);
      }),
    async list() {
      return (await load()).clients.map(publicOf);
    },
    revoke: (id) =>
      exclusive(async () => {
        const stored = await load();
        const kept = stored.clients.filter((client) => client.id !== id);
        if (kept.length === stored.clients.length) return false;
        await save({ v: 1, clients: kept });
        return true;
      }),
  };
}

// ---------------------------------------------------------------------------------------------
// The launcher's side

/** Where the launcher keeps the token the app issued it. */
export interface LocalTokenStore {
  read(): Promise<string | null>;
  write(token: string): Promise<void>;
}

/**
 * A token file, owner-only: its folder is created 0700 and must be this user's, private and not
 * a symlink; the file itself is read only when it is a private regular file of this user, and
 * written 0600 without following a symlink. Anything else is refused (read as no token, and
 * never written over), so another local user can't plant or redirect it.
 */
export function fileTokenStore(
  file: string,
  environment: EndpointEnvironment = {},
): LocalTokenStore {
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  return {
    async read() {
      try {
        await assertPrivate(dirname(file), 'directory', environment);
        await assertPrivate(file, 'file', environment);
        const handle = await open(file, fsConstants.O_RDONLY | noFollow);
        try {
          const text = (await handle.readFile('utf8')).trim();
          return text.length > 0 ? text : null;
        } finally {
          await handle.close();
        }
      } catch {
        return null;
      }
    },
    async write(token) {
      await privateFolder(dirname(file), environment);
      try {
        await assertPrivate(file, 'file', environment);
      } catch (error) {
        // Missing is fine (first approval); anything else in its place is not.
        if (!(error instanceof LocalEndpointError) || error.code !== 'missing') throw error;
      }
      const handle = await open(
        file,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | noFollow,
        0o600,
      );
      try {
        await handle.chmod(0o600);
        await handle.writeFile(`${token}\n`);
      } finally {
        await handle.close();
      }
    },
  };
}

export interface LocalBackendOptions extends EndpointEnvironment {
  /** The app's data folder (as the app uses it). */
  dataDir: string;
  /**
   * Where the client's token lives: one store, or one per client name (from its `initialize`),
   * so clients never share a token file.
   */
  tokens: LocalTokenStore | ((clientName: string) => LocalTokenStore);
  /** The MCP client's name (from its `initialize`), sent when connecting. */
  clientName: () => string;
  /** How long to wait for the user to approve a new client. Default 3 minutes. */
  approvalTimeoutMs?: number;
}

const NOT_RUNNING: McpToolOutcome = {
  status: 'refused',
  code: 'app_not_running',
  message: MCP_APP_NOT_RUNNING,
};

const NOT_VERIFIED: McpToolOutcome = {
  status: 'refused',
  code: 'app_not_verified',
  message:
    'The local CoPhrase endpoint failed its safety checks, so nothing was sent. Restart CoPhrase.',
};

type Open = { socket: Socket; pending: Map<string, (o: McpToolOutcome) => void> };

/**
 * The launcher's backend: each call goes over the socket to the running app, connecting on first
 * use and again after the connection drops. Before sending its token it checks the endpoint and
 * makes the app prove it holds the app secret. When nothing listens, calls fail with "Open
 * CoPhrase".
 */
export function localSocketBackend(options: LocalBackendOptions): McpToolBackend & {
  close(): void;
} {
  let connection: Promise<Open> | null = null;
  const fail = (outcome: McpToolOutcome) => Object.assign(new Error(outcome.status), { outcome });
  const connect = async (): Promise<Open> => {
    let endpoint: LocalEndpoint;
    try {
      endpoint = await resolveLocalEndpoint(options.dataDir, options);
    } catch (error) {
      throw fail(
        error instanceof LocalEndpointError && error.code === 'missing'
          ? NOT_RUNNING
          : NOT_VERIFIED,
      );
    }
    const name = options.clientName().slice(0, 200) || 'MCP client';
    const store = typeof options.tokens === 'function' ? options.tokens(name) : options.tokens;
    return new Promise<Open>((resolve, reject) => {
      const socket = createConnection(endpoint.path);
      const pending = new Map<string, (o: McpToolOutcome) => void>();
      const nonce = randomBytes(32).toString('base64url');
      let stage: 'proof' | 'welcome' | 'ready' = 'proof';
      const timeout = setTimeout(() => {
        if (stage === 'ready') return;
        reject(fail(notApproved('timeout')));
        socket.destroy();
      }, options.approvalTimeoutMs ?? 180_000);
      const settleAll = (outcome: McpToolOutcome) => {
        for (const resolvePending of pending.values()) resolvePending(outcome);
        pending.clear();
      };
      const end = (outcome: McpToolOutcome) => {
        clearTimeout(timeout);
        connection = null;
        if (stage !== 'ready') reject(fail(outcome));
        settleAll(outcome);
      };
      socket.on('error', () => end(NOT_RUNNING));
      socket.on('close', () => end(NOT_RUNNING));
      socket.on('connect', () => send(socket, { type: 'challenge', nonce }));
      frameReader(
        socket,
        (raw) => {
          const frame = AppFrame.safeParse(raw);
          if (!frame.success) return;
          const value = frame.data;
          if (stage === 'proof') {
            // Nothing secret is sent until the app proved itself.
            if (value.type !== 'proof' || !proofMatches(endpoint.secret, nonce, value.proof)) {
              end(NOT_VERIFIED);
              socket.destroy();
              return;
            }
            stage = 'welcome';
            void store.read().then((token) =>
              send(socket, {
                type: 'hello',
                client: { name },
                ...(token ? { token } : {}),
              }),
            );
            return;
          }
          if (value.type === 'welcome' && stage === 'welcome') {
            clearTimeout(timeout);
            const ready = () => {
              stage = 'ready';
              resolve({ socket, pending });
            };
            if (value.token) void store.write(value.token).then(ready, ready);
            else ready();
          } else if (value.type === 'refused') {
            end({
              status: 'refused',
              code: value.reason === 'denied' ? 'not_approved' : value.reason,
              message: value.message,
            });
            socket.destroy();
          } else if (value.type === 'result') {
            pending.get(value.id)?.(value.outcome);
            pending.delete(value.id);
          } else if (value.type === 'revoked') {
            end(revokedOutcome);
            socket.destroy();
          }
        },
        () => socket.destroy(),
      );
    });
  };
  return {
    async call(name, input) {
      let open;
      try {
        open = await (connection ??= connect());
      } catch (error) {
        connection = null;
        return (error as { outcome?: McpToolOutcome }).outcome ?? NOT_RUNNING;
      }
      const id = randomUUID();
      return new Promise<McpToolOutcome>((resolve) => {
        open.pending.set(id, resolve);
        send(open.socket, { type: 'call', id, name, arguments: input });
      });
    },
    close() {
      void connection?.then(({ socket }) => socket.destroy()).catch(() => undefined);
      connection = null;
    },
  };
}

const revokedOutcome: McpToolOutcome = {
  status: 'refused',
  code: 'revoked',
  message: 'This app was disconnected in CoPhrase. Approve it again to use your mail.',
};

function notApproved(code: string): McpToolOutcome {
  return {
    status: 'refused',
    code,
    message: 'CoPhrase didn’t answer. Approve this app in CoPhrase, then try again.',
  };
}
