// SPDX-License-Identifier: AGPL-3.0-only

import {
  AVATAR_ENTITY,
  CommandRequest,
  DEMO_COMMANDS,
  DEMO_NOTE_ENTITY,
  DemoNoteCreate,
  DemoNoteDelete,
  DemoNoteUpdate,
  ClaimNotificationsPayload,
  DismissNotificationsPayload,
  HTTP_STATUS,
  MAIL_COMMANDS,
  NOTIFICATION_COMMANDS,
  NOTIFICATION_ENTITIES,
  SETTINGS_COMMANDS,
  SETTINGS_ENTITIES,
  UpdateUserSettingPayload,
  type ApiError,
  type Avatar,
  type CapabilitiesResponse,
  type Capability,
  type FeatureFlags,
  type Change,
  type CommandResponse,
  type Deployment,
  type DemoNote,
  type Notification,
  type NotificationData,
  type UserSetting,
  type ErrorCode,
  type ServerEvent,
  type SessionResponse,
  type Transport,
  type TransportRequest,
  type TransportResponse,
} from '@cophrase/contracts';
import { defaultFeatureFlags } from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { FakeCalendar, type FakeCalendarOptions } from './fake-calendar.ts';
import { FakeCompose } from './fake-compose.ts';
import { FakeIdentity } from './fake-identity.ts';
import { FakeMail, type FakeMailOptions } from './fake-mail.ts';
import { SAMPLE_PNG } from './mail-dataset.ts';

interface StoredRow {
  scopeType: Change['scopeType'];
  scopeId: string;
  revision: number;
  data: DemoNote;
}

/** Rows of one snapshot page, before paging: what `/v1/snapshot` returns for a scope. */
export type FakeSnapshotRow = { entityId: string; revision: number; data: unknown };

/**
 * An add-on for the fake server: capabilities, scopes, rows, commands and routes the built-in
 * fakes do not know. By default it is asked after the built-in fakes, so it never changes what
 * they answer; `first` asks it before them.
 */
export interface FakeModule {
  /** Unique among the modules of one server. */
  id: string;
  /**
   * Ask this module before the built-in fakes for routes, commands and snapshot rows, so it can
   * answer requests they would refuse (a row of a scope they do not serve, a draft they do not
   * hold). Default false: asked after them.
   */
  first?: boolean;
  /**
   * Called once at the end of the server's constructor, after the built-in fakes exist. A module
   * that keeps state over the fake's mail, drafts or change log reads them from `server` here.
   */
  attach?(server: FakeServer): void;
  /** Added to `/v1/capabilities`. A built-in capability of the same name wins. */
  capabilities?(): Record<string, Capability>;
  /** Extra scopes listed in `/v1/session` after the built-in ones. */
  scopes?(): SessionResponse['scopes'];
  /** Whether the caller may read a scope the built-in fakes do not grant. */
  accessible?(scopeType: string, scopeId: string): boolean;
  /** Snapshot rows of an entity in a scope. Undefined means "not mine". */
  snapshotRows?(entity: string, scopeType: string, scopeId: string): FakeSnapshotRow[] | undefined;
  /**
   * Runs before any command is applied (built-in or module). An error refuses the command with
   * it; undefined lets it through.
   */
  checkCommand?(command: CommandRequest): ApiError | undefined;
  /** Answers a command no built-in fake knows. Undefined means "not mine". */
  command?(command: CommandRequest): CommandResponse | undefined;
  /** Answers a request no built-in fake serves. Undefined means "not mine". */
  route?(request: {
    method: string;
    path: string;
    query: URLSearchParams;
    body: unknown;
  }): TransportResponse | undefined;
}

export interface FakeServerOptions {
  organizationId?: Id<'org'>;
  /** Add-ons that answer what the built-in fakes do not (see `FakeModule`). */
  modules?: readonly FakeModule[];
  /**
   * What `/v1/capabilities` reports as the deployment. Default `embedded`, what the built-in
   * server reports; `remote` is a server that listens on a network.
   */
  deployment?: Deployment;
  /** Emit a `changes` event after every applied command. Default true. */
  autoEmit?: boolean;
  /** Default page sizes when the request has no `limit`. */
  defaultLimit?: number;
  organizationName?: string;
  /** Leave `seq` out of applied command responses (it is optional in the contract). */
  omitCommandSeq?: boolean;
  /** Serve the mail read API and commands over a generated dataset. */
  mail?: FakeMailOptions | boolean;
  /** Serve calendar stubs for the mail mailboxes (needs `mail`; see fake-calendar.ts). */
  calendar?: FakeCalendarOptions | boolean;
  /**
   * Report the `avatars` capability and serve the avatar map (`seedAvatar`) and its images (a
   * 1×1 PNG for every seeded image). `publicImageBase` defaults to `/v1/public/avatars/i/`.
   */
  avatars?: { publicImageBase?: string } | boolean;
}

/**
 * An in-memory implementation of the server contract, enough to exercise
 * clients: commands (idempotent by id), the change feed with retention, paged snapshots
 * with watermarks, capabilities and events, for the `demo_note` entity.
 * Not a reference implementation of the real server.
 */
export class FakeServer {
  readonly organizationId: Id<'org'>;
  readonly organizationName: string;
  readonly userId: Id<'usr'> = newId('usr');
  /** `features` in capabilities (tests switch flags here). */
  features: FeatureFlags = defaultFeatureFlags();
  readonly #deployment: Deployment;
  readonly #omitCommandSeq: boolean;
  readonly #rows = new Map<string, StoredRow>();
  /** `user_setting` rows by key (scope: the fake user). */
  readonly #settings = new Map<string, { revision: number; data: UserSetting }>();
  /** `avatar` rows by key (scope: the fake user), with the `avatars` option. */
  readonly #avatars = new Map<string, Avatar>();
  readonly #publicImageBase: string | undefined;
  /** `notification` rows (scope: the fake user). */
  readonly #notifications = new Map<Id<'ntf'>, Notification>();
  readonly #changes: Change[] = [];
  readonly #commands = new Map<string, { fingerprint: string; response: CommandResponse }>();
  readonly #listeners = new Set<(event: ServerEvent) => void>();
  readonly #autoEmit: boolean;
  readonly #defaultLimit: number;
  readonly #modules: readonly FakeModule[];
  #seq = 0n;
  #prunedThrough = 0n;
  #rejectNext: { code: ErrorCode; message: string; details?: Record<string, unknown> } | undefined;
  #offline = false;
  readonly #revoked = new Set<string>();
  /** Every request received, for assertions. */
  readonly requests: TransportRequest[] = [];
  /** Runs before each request is handled; tests use it to interleave writes. */
  beforeRequest: ((request: TransportRequest) => void | Promise<void>) | undefined;
  /** The server's clock (check-in checkpoints); tests replace it to move time. */
  clock: () => number = () => Date.now();
  /** Mail state, when enabled with the `mail` option. */
  readonly mail: FakeMail | undefined;
  /** Drafts, sending and uploads (with `mail`). */
  readonly compose: FakeCompose | undefined;
  /** Send-as aliases, signatures, templates and contact suggestions (with `mail`). */
  readonly identity: FakeIdentity | undefined;
  /** Calendars, events, instances and calendar commands (with `mail` and `calendar`). */
  readonly calendar: FakeCalendar | undefined;

  constructor(options: FakeServerOptions = {}) {
    this.organizationId = options.organizationId ?? newId('org');
    this.organizationName = options.organizationName ?? 'Northwind';
    this.#deployment = options.deployment ?? 'embedded';
    this.#omitCommandSeq = options.omitCommandSeq ?? false;
    this.#modules = options.modules ?? [];
    const ids = new Set<string>();
    for (const module of this.#modules) {
      if (ids.has(module.id)) throw new Error(`Two fake modules have the id "${module.id}".`);
      ids.add(module.id);
    }
    this.#autoEmit = options.autoEmit ?? true;
    this.#defaultLimit = options.defaultLimit ?? 500;
    this.#publicImageBase = options.avatars
      ? ((options.avatars === true ? undefined : options.avatars.publicImageBase) ??
        '/v1/public/avatars/i/')
      : undefined;
    if (options.mail) {
      this.mail = new FakeMail(
        {
          organizationId: this.organizationId,
          userId: this.userId,
          append: (change) => this.#append(change),
          notify: (data) => void this.notify(data),
          setting: (key) => this.#settings.get(key)?.data.value,
          clock: () => this.clock(),
        },
        options.mail === true ? {} : options.mail,
      );
      const mail = this.mail;
      const host = {
        organizationId: this.organizationId,
        userId: this.userId,
        append: (change: Parameters<FakeServer['appendChange']>[0]) => this.#append(change),
        notify: (data: NotificationData) => void this.notify(data),
        mailboxes: () =>
          mail.mailboxes
            .filter((box) => box.status !== 'removing')
            .map((box) => ({
              id: box.id,
              address: box.address,
              displayName: box.displayName,
              provider: box.provider,
              send: box.capabilities.send,
              services: box.services ?? ['mail'],
              autoReplies: box.capabilities.autoReplies === true,
              contactsWrite: box.capabilities.contactsWrite === true,
              calendarManage: box.capabilities.calendarManage === true,
            })),
        message: (id: Id<'msg'>) => mail.findMessage(id),
        aliases: () => this.identity?.aliases ?? [],
        threadMessages: (id: Id<'thr'>) => mail.threadMessages(id),
        setting: (key: 'compose' | 'calendar') => this.#settings.get(key)?.data.value,
        clock: () => this.clock(),
      };
      this.compose = new FakeCompose(host);
      this.identity = new FakeIdentity(host);
      if (options.calendar) {
        // As a link with the whole scope set: calendar granted and on for Google and Outlook.
        for (const box of mail.mailboxes) {
          if (box.provider === 'imap') continue;
          mail.updateMailbox(box.id, {
            services: ['mail', 'calendar'],
            capabilities: {
              calendar: {
                read: true,
                write: true,
                conference: box.provider === 'gmail' ? 'meet' : null,
                sendUpdatesChoice: box.provider === 'gmail',
              },
              calendarManage: true,
            },
          });
        }
      }
      this.calendar = options.calendar
        ? new FakeCalendar(host, options.calendar === true ? {} : options.calendar)
        : undefined;
    } else {
      if (options.calendar) throw new Error('The fake calendar needs the mail option');
      this.compose = undefined;
      this.identity = undefined;
      this.calendar = undefined;
    }
    for (const module of this.#modules) module.attach?.(this);
  }

  /** Modules asked before (`first`) or after the built-in fakes. */
  #modulesAt(first: boolean): FakeModule[] {
    return this.#modules.filter((module) => (module.first ?? false) === first);
  }

  /** Append a change to the log as a module fake would; returns its seq. */
  appendChange(change: Omit<Change, 'seq' | 'actor'> & { actor?: string }): string {
    return this.#append(change);
  }

  /** Append a change to the log (for module fakes) and return its seq. */
  #append(change: Omit<Change, 'seq' | 'actor'> & { actor?: string }): string {
    this.#seq += 1n;
    const seq = this.#seq.toString();
    this.#changes.push({ actor: 'system:fake', ...change, seq });
    this.#pendingEmit = true;
    queueMicrotask(() => {
      if (!this.#pendingEmit || !this.#autoEmit) return;
      this.#pendingEmit = false;
      this.emit({ type: 'changes', seq: this.seq });
    });
    return seq;
  }

  #pendingEmit = false;

  /** Write a notification for the user, as server modules do. */
  notify(data: NotificationData): Notification {
    const row: Notification = {
      id: newId('ntf'),
      userId: this.userId,
      data,
      claimedBy: null,
      dismissedAt: null,
      createdAt: new Date().toISOString(),
      revision: 1,
    };
    this.#notifications.set(row.id, row);
    this.#putNotification(row);
    return row;
  }

  /** Add or replace an entry of the user's avatar map, as the server's pipeline would. */
  seedAvatar(entry: Omit<Avatar, 'revision'>): Avatar {
    if (!this.#publicImageBase) throw new Error('The fake avatar map needs the avatars option');
    const revision = (this.#avatars.get(entry.key)?.revision ?? 0) + 1;
    const row: Avatar = { ...entry, revision };
    this.#avatars.set(row.key, row);
    this.#append({
      scopeType: 'user',
      scopeId: this.userId,
      entity: AVATAR_ENTITY,
      entityId: row.key,
      op: 'upsert',
      revision,
      data: row,
    });
    return row;
  }

  /** The avatar image routes: bytes for any image a seeded entry names. */
  #avatarImage(url: URL): TransportResponse | undefined {
    if (!this.#publicImageBase) return undefined;
    const person = /^\/v1\/mail\/avatars\/image\/([^/]+)$/.exec(url.pathname);
    const base = this.#publicImageBase.startsWith('/')
      ? this.#publicImageBase
      : new URL(this.#publicImageBase).pathname;
    const sha = url.pathname.startsWith(base) ? url.pathname.slice(base.length) : undefined;
    const image = person ? decodeURIComponent(person[1]!) : sha;
    if (image === undefined) return undefined;
    const known = [...this.#avatars.values()].some(
      (row) => row.image === image && (person ? row.kind === 'person' : row.kind !== 'person'),
    );
    if (!known) return error('not_found', 'No such avatar image');
    return respond(200, SAMPLE_PNG, {
      'content-type': 'image/png',
      'cache-control': 'private, max-age=31536000, immutable',
    });
  }

  /** A stored user setting's value (undefined when none is stored). */
  userSetting(key: string): unknown {
    return this.#settings.get(key)?.data.value;
  }

  get notifications(): Notification[] {
    return [...this.#notifications.values()];
  }

  #putNotification(row: Notification, commandId?: Id<'cmd'>): string {
    return this.#append({
      scopeType: 'user',
      scopeId: this.userId,
      entity: NOTIFICATION_ENTITIES.notification,
      entityId: row.id,
      op: 'upsert',
      revision: row.revision,
      data: row,
      ...(commandId ? { commandId } : {}),
    });
  }

  get seq(): string {
    return this.#seq.toString();
  }

  get notes(): DemoNote[] {
    return [...this.#rows.values()].map((row) => row.data);
  }

  get changeLog(): readonly Change[] {
    return this.#changes;
  }

  /** Make every request fail as if the network were down. */
  setOffline(offline: boolean) {
    this.#offline = offline;
  }

  /** The next command is rejected with this error (and `details`, when given). */
  rejectNextCommand(
    code: ErrorCode = 'conflict',
    message = 'Rejected by test',
    details?: Record<string, unknown>,
  ) {
    this.#rejectNext = { code, message, ...(details ? { details } : {}) };
  }

  /** Drop changes up to `seq`; older cursors then get `410 cursor_expired`. */
  prune(throughSeq: string = this.seq) {
    this.#prunedThrough = BigInt(throughSeq);
    for (let i = this.#changes.length - 1; i >= 0; i--) {
      if (BigInt(this.#changes[i]!.seq) <= this.#prunedThrough) this.#changes.splice(i, 1);
    }
  }

  /** Revoke access to a scope and tell clients. */
  revoke(scope: { type: string; id: string }) {
    this.#revoked.add(`${scope.type}:${scope.id}`);
    this.emit({ type: 'scopes_revoked', scopes: [scope] });
  }

  emit(event: ServerEvent) {
    for (const listener of this.#listeners) listener(event);
  }

  /** Apply a command as another client would (its changes are not echoes for anyone else). */
  async externalCommand(type: string, payload: unknown): Promise<CommandResponse> {
    const response = await this.handle({
      method: 'POST',
      path: '/v1/commands',
      body: { id: newId('cmd'), type, payload },
    });
    return response.body as CommandResponse;
  }

  /** Seed a note directly (no command id). */
  seedNote(text: string): DemoNote {
    const id = newId('dmn');
    this.#write(undefined, 'user:seed', { op: 'upsert', id, text });
    return this.#rows.get(id)!.data;
  }

  /** A Transport bound to this server, for unit tests. */
  transport(): Transport {
    return {
      request: (request) => this.handle(request),
      subscribe: (onEvent) => {
        this.#listeners.add(onEvent);
        return () => this.#listeners.delete(onEvent);
      },
      blobUrl: (path) => `fake://${path}`,
    };
  }

  async handle(request: TransportRequest): Promise<TransportResponse> {
    this.requests.push(request);
    await this.beforeRequest?.(request);
    if (this.#offline) throw new Error('Network down (fake server offline)');
    const url = new URL(request.path, 'http://fake.local');
    const q = url.searchParams;
    if (request.method === 'GET' && url.pathname === '/v1/capabilities')
      return ok(this.#capabilities());
    if (request.method === 'GET' && url.pathname === '/v1/session') return ok(this.#session());
    if (request.method === 'GET' && url.pathname === '/v1/changes') return this.#readChanges(q);
    if (request.method === 'GET' && url.pathname === '/v1/snapshot') return this.#readSnapshot(q);
    if (request.method === 'POST' && url.pathname === '/v1/commands')
      return this.#command(request.body);
    const early = this.#moduleRoute(true, request, url);
    if (early) return early;
    const avatar = request.method === 'GET' ? this.#avatarImage(url) : undefined;
    if (avatar) return avatar;
    const compose = await this.compose?.handle(request.method, url, request.body, respond);
    if (compose) return compose;
    const identity = this.identity?.handle(request.method, url, respond);
    if (identity) return identity;
    const calendar = this.calendar?.handle(request.method, url, respond);
    if (calendar) return calendar;
    const mail = this.mail?.handle(request.method, url, request.body, respond);
    if (mail) return mail;
    const late = this.#moduleRoute(false, request, url);
    if (late) return late;
    return error('not_found', `No route for ${request.method} ${url.pathname}`);
  }

  #moduleRoute(first: boolean, request: TransportRequest, url: URL): TransportResponse | undefined {
    for (const module of this.#modulesAt(first)) {
      const added = module.route?.({
        method: request.method,
        path: url.pathname,
        query: url.searchParams,
        body: request.body,
      });
      if (added) return added;
    }
    return undefined;
  }

  #moduleRows(first: boolean, entity: string, scopeType: string, scopeId: string) {
    for (const module of this.#modulesAt(first)) {
      const rows = module.snapshotRows?.(entity, scopeType, scopeId);
      if (rows) return rows;
    }
    return undefined;
  }

  #moduleCommand(first: boolean, command: CommandRequest): CommandResponse | undefined {
    for (const module of this.#modulesAt(first)) {
      const added = module.command?.(command);
      if (added) return added;
    }
    return undefined;
  }

  #session(): SessionResponse {
    return {
      user: { id: this.userId, name: 'Test User', email: 'user@example.com' },
      organization: { id: this.organizationId, name: this.organizationName, slug: 'northwind' },
      scopes: [
        { type: 'organization', id: this.organizationId },
        { type: 'user', id: this.userId },
        ...(this.mail?.scopes() ?? []),
        ...this.#modules.flatMap((module) => module.scopes?.() ?? []),
      ],
    };
  }

  #moduleCapabilities(): Record<string, Capability> {
    const added: Record<string, Capability> = {};
    for (const module of this.#modules) Object.assign(added, module.capabilities?.());
    return added;
  }

  #capabilities(): CapabilitiesResponse {
    return {
      apiVersion: 1,
      minClientVersion: 1,
      deployment: this.#deployment,
      capabilities: {
        ...this.#moduleCapabilities(),
        demoNotes: { version: 1 },
        ...(this.mail
          ? {
              mail: { version: 1 },
              // A server that listens on a network sends while every client is closed.
              scheduledSend: { version: 1, whileAppClosed: this.#deployment === 'remote' },
              mailLinking: this.mail.oauth.capability(this.#deployment),
            }
          : {}),
        ...(this.calendar ? { calendar: { version: 1 } } : {}),
        ...(this.#publicImageBase
          ? { avatars: { version: 1, publicImageBase: this.#publicImageBase } }
          : {}),
      },
      features: { ...this.features },
    };
  }

  #readChanges(q: URLSearchParams): TransportResponse {
    const cursorRaw = q.get('cursor') ?? '0';
    if (!/^\d+$/.test(cursorRaw)) return error('bad_request', 'Invalid cursor');
    const cursor = BigInt(cursorRaw);
    if (cursor < this.#prunedThrough)
      return error('cursor_expired', 'Cursor is older than the retention window');
    const limit = Number(q.get('limit') ?? this.#defaultLimit);
    const entities = q.get('entity')?.split(',').filter(Boolean);
    const newer = this.#changes.filter((c) => BigInt(c.seq) > cursor);
    const after = entities ? newer.filter((c) => entities.includes(c.entity)) : newer;
    const page = after.slice(0, limit);
    const last = page.at(-1);
    // With an entity filter and nothing left, the cursor moves to the present.
    const end = entities && after.length === page.length ? this.seq : undefined;
    return ok({
      changes: page,
      cursor: end ?? (last ? last.seq : cursorRaw),
      hasMore: after.length > page.length,
    });
  }

  #readSnapshot(q: URLSearchParams): TransportResponse {
    const entity = q.get('entity');
    const scopeType = q.get('scopeType');
    const scopeId = q.get('scopeId');
    if (!entity || !scopeType || !scopeId)
      return error('bad_request', 'entity, scopeType and scopeId are required');
    const key = `${scopeType}:${scopeId}`;
    const accessible =
      !this.#revoked.has(key) &&
      ((scopeType === 'organization' && scopeId === this.organizationId) ||
        (scopeType === 'user' && scopeId === this.userId) ||
        (scopeType === 'mailbox' && this.mail?.mailbox(scopeId as Id<'mbx'>) !== undefined) ||
        this.#modules.some((module) => module.accessible?.(scopeType, scopeId) === true));
    if (!accessible) return error('forbidden', 'Scope not accessible');
    const mailRows =
      this.#moduleRows(true, entity, scopeType, scopeId) ??
      this.mail?.snapshotRows(entity, scopeType, scopeId) ??
      this.compose?.snapshotRows(entity, scopeType, scopeId) ??
      this.identity?.snapshotRows(entity, scopeType, scopeId) ??
      this.calendar?.snapshotRows(entity, scopeType, scopeId) ??
      this.#moduleRows(false, entity, scopeType, scopeId);
    if (mailRows) {
      const offset = Number(q.get('cursor') ?? 0);
      const limit = Number(q.get('limit') ?? this.#defaultLimit);
      const hasMore = offset + limit < mailRows.length;
      return ok({
        rows: mailRows.slice(offset, offset + limit),
        ...(hasMore ? { cursor: String(offset + limit) } : {}),
        hasMore,
        watermark: this.seq,
      });
    }
    if (entity === AVATAR_ENTITY && scopeType === 'user') {
      const rows = [...this.#avatars.values()].map((row) => ({
        entityId: row.key,
        revision: row.revision,
        data: row,
      }));
      return ok({ rows, hasMore: false, watermark: this.seq });
    }
    if (entity === NOTIFICATION_ENTITIES.notification && scopeType === 'user') {
      const rows = [...this.#notifications.values()].map((row) => ({
        entityId: row.id,
        revision: row.revision,
        data: row,
      }));
      return ok({ rows, hasMore: false, watermark: this.seq });
    }
    if (entity === SETTINGS_ENTITIES.userSetting && scopeType === 'user') {
      const rows = [...this.#settings.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([entityId, row]) => ({ entityId, revision: row.revision, data: row.data }));
      return ok({ rows, hasMore: false, watermark: this.seq });
    }
    if (entity !== DEMO_NOTE_ENTITY || scopeType !== 'organization') {
      return ok({ rows: [], hasMore: false, watermark: this.seq });
    }
    const offset = Number(q.get('cursor') ?? 0);
    const limit = Number(q.get('limit') ?? this.#defaultLimit);
    const all = [...this.#rows.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
    const page = all.slice(offset, offset + limit);
    const hasMore = offset + limit < all.length;
    return ok({
      rows: page.map(([entityId, row]) => ({ entityId, revision: row.revision, data: row.data })),
      ...(hasMore ? { cursor: String(offset + limit) } : {}),
      hasMore,
      watermark: this.seq,
    });
  }

  #command(body: unknown): TransportResponse {
    const parsed = CommandRequest.safeParse(body);
    if (!parsed.success) return error('bad_request', 'Invalid command');
    const command = parsed.data;
    const fingerprint = JSON.stringify([command.type, command.payload]);
    const stored = this.#commands.get(command.id);
    if (stored) {
      if (stored.fingerprint !== fingerprint)
        return error('idempotency_mismatch', 'Command id reused with a different payload');
      return ok(stored.response);
    }
    let response = this.#apply(command);
    if (this.#omitCommandSeq && response.status === 'applied') {
      const { seq: _seq, ...rest } = response;
      response = rest;
    }
    this.#commands.set(command.id, { fingerprint, response });
    if (response.status === 'applied' && this.#autoEmit) {
      this.#pendingEmit = false;
      this.emit({ type: 'changes', seq: this.seq });
    }
    return ok(response);
  }

  #apply(command: CommandRequest): CommandResponse {
    const reject = (code: ErrorCode, message: string): CommandResponse => ({
      id: command.id,
      status: 'rejected',
      error: { code, message },
    });
    if (this.#rejectNext) {
      const error = this.#rejectNext;
      this.#rejectNext = undefined;
      return { id: command.id, status: 'rejected', error };
    }
    for (const module of this.#modules) {
      const refusal = module.checkCommand?.(command);
      if (refusal) return { id: command.id, status: 'rejected', error: refusal };
    }
    const actor = 'user:fake';
    switch (command.type) {
      case DEMO_COMMANDS.create: {
        const p = DemoNoteCreate.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        if (this.#rows.has(p.data.id)) return reject('conflict', 'Note exists');
        const seq = this.#write(command.id, actor, {
          op: 'upsert',
          id: p.data.id,
          text: p.data.text,
        });
        return { id: command.id, status: 'applied', result: this.#rows.get(p.data.id)!.data, seq };
      }
      case DEMO_COMMANDS.update: {
        const p = DemoNoteUpdate.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const row = this.#rows.get(p.data.id);
        if (!row) return reject('not_found', 'No such note');
        if (command.expectedRevision !== undefined && command.expectedRevision !== row.revision) {
          return reject('revision_mismatch', 'Note changed');
        }
        const seq = this.#write(command.id, actor, {
          op: 'upsert',
          id: p.data.id,
          text: p.data.text,
        });
        return { id: command.id, status: 'applied', result: this.#rows.get(p.data.id)!.data, seq };
      }
      case DEMO_COMMANDS.delete: {
        const p = DemoNoteDelete.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        if (!this.#rows.has(p.data.id)) return reject('not_found', 'No such note');
        const seq = this.#write(command.id, actor, { op: 'delete', id: p.data.id });
        return { id: command.id, status: 'applied', seq };
      }
      case SETTINGS_COMMANDS.update: {
        const p = UpdateUserSettingPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const current = this.#settings.get(p.data.key);
        if (current && JSON.stringify(current.data.value) === JSON.stringify(p.data.value)) {
          return { id: command.id, status: 'applied', result: current.data };
        }
        const revision = (current?.revision ?? 0) + 1;
        const data: UserSetting = {
          key: p.data.key,
          userId: this.userId,
          value: p.data.value,
          revision,
        };
        this.#settings.set(p.data.key, { revision, data });
        this.#seq += 1n;
        const seq = this.#seq.toString();
        this.#changes.push({
          seq,
          scopeType: 'user',
          scopeId: this.userId,
          entity: SETTINGS_ENTITIES.userSetting,
          entityId: p.data.key,
          op: 'upsert',
          revision,
          actor,
          commandId: command.id,
          data,
        });
        return { id: command.id, status: 'applied', result: data, seq };
      }
      case NOTIFICATION_COMMANDS.dismiss:
      case NOTIFICATION_COMMANDS.claim: {
        const dismiss = command.type === NOTIFICATION_COMMANDS.dismiss;
        const p = (dismiss ? DismissNotificationsPayload : ClaimNotificationsPayload).safeParse(
          command.payload,
        );
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const claimed: Id<'ntf'>[] = [];
        let seq: string | undefined;
        for (const id of p.data.ids) {
          const row = this.#notifications.get(id);
          if (!row) continue;
          if (dismiss && row.dismissedAt !== null) continue;
          if (!dismiss && row.claimedBy !== null) continue;
          const next: Notification = dismiss
            ? { ...row, dismissedAt: new Date().toISOString(), revision: row.revision + 1 }
            : {
                ...row,
                claimedBy: 'deviceId' in p.data ? String(p.data.deviceId) : null,
                revision: row.revision + 1,
              };
          this.#notifications.set(id, next);
          claimed.push(id);
          seq = this.#putNotification(next, command.id);
        }
        return {
          id: command.id,
          status: 'applied',
          ...(dismiss ? {} : { result: { claimed } }),
          ...(seq ? { seq } : {}),
        };
      }
      case MAIL_COMMANDS.setServices: {
        // Mail sets the services; calendar purges or re-reads the account's calendars.
        const response = this.mail?.command(command);
        if (!response) return reject('bad_request', `Unknown command ${command.type}`);
        if (response.status === 'applied') {
          const { mailboxId } = command.payload as { mailboxId: Id<'mbx'> };
          const seq = this.calendar?.servicesChanged(mailboxId);
          if (seq) return { ...response, seq };
        }
        return response;
      }
      default: {
        const answer =
          this.#moduleCommand(true, command) ??
          this.mail?.command(command) ??
          this.compose?.command(command) ??
          this.identity?.command(command) ??
          this.calendar?.command(command) ??
          this.#moduleCommand(false, command);
        if (answer) return answer;
        return reject('bad_request', `Unknown command ${command.type}`);
      }
    }
  }

  #write(
    commandId: Id<'cmd'> | undefined,
    actor: string,
    op: { op: 'upsert'; id: Id<'dmn'>; text: string } | { op: 'delete'; id: Id<'dmn'> },
  ): string {
    const now = new Date().toISOString();
    const existing = this.#rows.get(op.id);
    const revision = (existing?.revision ?? 0) + 1;
    this.#seq += 1n;
    const seq = this.#seq.toString();
    const base = {
      seq,
      scopeType: 'organization' as const,
      scopeId: this.organizationId,
      entity: DEMO_NOTE_ENTITY,
      entityId: op.id,
      revision,
      actor,
      ...(commandId ? { commandId } : {}),
    };
    if (op.op === 'upsert') {
      const data: DemoNote = {
        id: op.id,
        organizationId: this.organizationId,
        text: op.text,
        revision,
        createdAt: existing?.data.createdAt ?? now,
        updatedAt: now,
      };
      this.#rows.set(op.id, {
        scopeType: 'organization',
        scopeId: this.organizationId,
        revision,
        data,
      });
      this.#changes.push({ ...base, op: 'upsert', data });
    } else {
      this.#rows.delete(op.id);
      this.#changes.push({ ...base, op: 'delete' });
    }
    return seq;
  }
}

function ok(body: unknown): TransportResponse {
  return { status: 200, headers: { 'content-type': 'application/json' }, body };
}

function respond(
  status: number,
  body: unknown,
  headers: Record<string, string> = { 'content-type': 'application/json' },
): TransportResponse {
  return { status, headers, body };
}

function error(code: ErrorCode, message: string): TransportResponse {
  const body: ApiError = { code, message };
  return { status: HTTP_STATUS[code], headers: { 'content-type': 'application/json' }, body };
}
