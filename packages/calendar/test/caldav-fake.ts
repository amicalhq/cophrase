// SPDX-License-Identifier: AGPL-3.0-only

// A fake CalDAV server over real HTTP on loopback, shaped like iCloud: the entry point redirects
// to the account's own path, discovery goes principal → calendar home, sync is RFC 6578
// sync-collection with tokens that `expireCursors` invalidates, and writes honour If-Match and
// If-None-Match. Its scenario driver changes the store behind the adapter's back, as another
// client (or another person) would.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CalendarAccessRole } from '@cophrase/contracts';
import type {
  CalendarScenarioDriver,
  ScenarioEvent,
} from '@cophrase/mail-providers/calendar/conformance';
import type { ProviderEventPatch, ProviderEventTime } from '@cophrase/mail-providers/calendar';
import type { Component } from '../src/ics/lexer.ts';
import {
  applyPatch,
  eventsOf,
  excludeOccurrence,
  finish,
  keyOf,
  newCalendarObject,
  occurrencesOf,
  overrideFor,
  parseCalendarObject,
  partsOf,
} from '../src/caldav/ical.ts';
import { child, children, escapeXml, NS, parseXml, textOf } from '../src/caldav/xml.ts';

interface Resource {
  ics: string;
  etag: string;
}

interface FakeCalendar {
  id: string;
  name: string;
  color: string;
  accessRole: CalendarAccessRole;
  resources: Map<string, Resource>;
  /** Change log: the sequence number of each change and the resource it touched. */
  log: Array<{ seq: number; name: string }>;
  seq: number;
}

export interface FakeCalDavOptions {
  username: string;
  password: string;
  /** The account's calendar address (`calendar-user-address-set`). */
  address: string;
}

const PRINCIPAL = '/1234567/principal/';
const HOME = '/1234567/calendars/';
const ENTRY = '/';
const now = () => new Date();
const context = (address: string) => ({ address, now });

function xml(body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:A="http://apple.com/ns/ical/" xmlns:CS="http://calendarserver.org/ns/">${body}</multistatus>`;
}

function response(href: string, props: string, status = 200): string {
  return `<response><href>${escapeXml(href)}</href><propstat><prop>${props}</prop><status>HTTP/1.1 ${status} OK</status></propstat></response>`;
}

export class FakeCalDav {
  readonly options: FakeCalDavOptions;
  #server: Server | null = null;
  #url = '';
  #epoch = 1;
  #calendars = new Map<string, FakeCalendar>();
  #throttle: { count: number; retryAfterMs: number } = { count: 0, retryAfterMs: 0 };
  #loseNext = false;
  #sent: Array<'all' | 'none'> = [];
  #counter = 0;
  /** Requests served, by method (tests check what a quiet poll costs). */
  readonly requests: string[] = [];
  /** Answers a sync-collection with an empty token with 403 (servers without it). */
  refuseInitialSync = false;

  constructor(options: FakeCalDavOptions) {
    this.options = options;
    this.reset();
  }

  /** The entry point a client is configured with. */
  get url(): string {
    return `${this.#url}${ENTRY}`;
  }

  async start(): Promise<void> {
    this.#server = createServer((req, res) => {
      void this.#handle(req, res).catch(() => {
        res.statusCode = 500;
        res.end();
      });
    });
    await new Promise<void>((resolve) => this.#server!.listen(0, '127.0.0.1', resolve));
    const { port } = this.#server.address() as AddressInfo;
    this.#url = `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    if (!this.#server) return;
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server!.close(() => resolve()));
    this.#server = null;
  }

  reset(): void {
    this.#calendars.clear();
    this.#addCalendar('home', 'Home', 'owner');
    this.#sent = [];
    this.#throttle = { count: 0, retryAfterMs: 0 };
    this.#loseNext = false;
    this.refuseInitialSync = false;
    this.requests.length = 0;
  }

  #addCalendar(id: string, name: string, accessRole: CalendarAccessRole): FakeCalendar {
    const calendar: FakeCalendar = {
      id,
      name,
      color: '#1BADF8FF',
      accessRole,
      resources: new Map(),
      log: [],
      seq: 0,
    };
    this.#calendars.set(id, calendar);
    return calendar;
  }

  calendarUrl(id: string): string {
    return `${this.#url}${HOME}${id}/`;
  }

  #calendarOf(id: string): FakeCalendar {
    const key = id.startsWith('http')
      ? new URL(id).pathname.split('/').filter(Boolean).at(-1)!
      : id;
    const calendar = this.#calendars.get(key);
    if (!calendar) throw new Error(`No fake calendar ${id}`);
    return calendar;
  }

  #token(calendar: FakeCalendar): string {
    return `http://fake.invalid/sync/${this.#epoch}-${calendar.seq}`;
  }

  #write(calendar: FakeCalendar, name: string, calendarObject: Component | null): Resource | null {
    calendar.seq += 1;
    calendar.log.push({ seq: calendar.seq, name });
    if (!calendarObject) {
      calendar.resources.delete(name);
      return null;
    }
    const ics = finish(calendarObject);
    const resource = { ics, etag: `"${calendar.seq}-${(this.#counter += 1)}"` };
    calendar.resources.set(name, resource);
    if (/^ATTENDEE/m.test(ics)) this.#sent.push('all');
    return resource;
  }

  // --- HTTP ------------------------------------------------------------------------------------

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const method = req.method ?? 'GET';
    this.requests.push(method);
    const path = decodeURI(new URL(req.url ?? '/', this.#url).pathname);
    if (this.#throttle.count > 0) {
      this.#throttle.count -= 1;
      res.writeHead(429, { 'retry-after': String(this.#throttle.retryAfterMs / 1000) });
      res.end();
      return;
    }
    const auth = req.headers.authorization ?? '';
    const expected = `Basic ${Buffer.from(`${this.options.username}:${this.options.password}`).toString('base64')}`;
    if (auth !== expected) {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="fake"' });
      res.end();
      return;
    }
    const send = (status: number, text = '', headers: Record<string, string> = {}) => {
      if (this.#loseNext && ['PUT', 'DELETE'].includes(method)) {
        this.#loseNext = false;
        res.socket?.destroy();
        return;
      }
      res.writeHead(status, {
        ...(text ? { 'content-type': 'application/xml; charset=utf-8' } : {}),
        ...headers,
      });
      res.end(text);
    };
    // iCloud's entry point sends the client to the account's own location.
    if (path === '/' && method === 'PROPFIND') {
      return send(
        207,
        xml(
          response(
            '/',
            `<current-user-principal><href>${PRINCIPAL}</href></current-user-principal>`,
          ),
        ),
      );
    }
    if (path === PRINCIPAL && method === 'PROPFIND') {
      return send(
        207,
        xml(
          response(
            PRINCIPAL,
            `<C:calendar-home-set><href>${this.#url}${HOME}</href></C:calendar-home-set>` +
              `<C:calendar-user-address-set><href>mailto:${this.options.address}</href><href>/1234567/principal/</href></C:calendar-user-address-set>`,
          ),
        ),
      );
    }
    if (path === HOME && method === 'PROPFIND') {
      let out = response(HOME, '<resourcetype><collection/></resourcetype>');
      for (const calendar of this.#calendars.values()) {
        const privileges =
          calendar.accessRole === 'reader'
            ? '<privilege><read/></privilege>'
            : '<privilege><read/></privilege><privilege><write/></privilege>';
        out += response(
          `${HOME}${calendar.id}/`,
          `<resourcetype><collection/><C:calendar/>${calendar.accessRole === 'writer' ? '<CS:shared/>' : ''}</resourcetype>` +
            `<displayname>${escapeXml(calendar.name)}</displayname><A:calendar-color>${calendar.color}</A:calendar-color>` +
            `<C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>` +
            `<current-user-privilege-set>${privileges}</current-user-privilege-set>`,
        );
      }
      // A reminders list: VTODO only, never listed as a calendar.
      out += response(
        `${HOME}tasks/`,
        `<resourcetype><collection/><C:calendar/></resourcetype><displayname>Reminders</displayname>` +
          `<C:supported-calendar-component-set><C:comp name="VTODO"/></C:supported-calendar-component-set>`,
      );
      return send(207, xml(out));
    }
    const match = /^\/1234567\/calendars\/([^/]+)\/([^/]*)$/.exec(path);
    const calendar = match ? this.#calendars.get(match[1]!) : undefined;
    if (!match || !calendar) return send(404);
    const name = match[2]!;
    if (!name) return this.#collection(calendar, method, req, body, send);
    const resource = calendar.resources.get(name);
    const ifMatch = req.headers['if-match'];
    if (method === 'GET') {
      return resource
        ? send(200, resource.ics, { 'content-type': 'text/calendar', etag: resource.etag })
        : send(404);
    }
    if (method === 'DELETE') {
      if (!resource) return send(404);
      if (ifMatch && ifMatch !== '*' && ifMatch !== resource.etag) return send(412);
      this.#write(calendar, name, null);
      return send(204);
    }
    if (method === 'PUT') {
      if (calendar.accessRole === 'reader') return send(403);
      if (req.headers['if-none-match'] === '*' && resource) return send(412);
      if (ifMatch && (!resource || (ifMatch !== '*' && ifMatch !== resource.etag)))
        return send(412);
      const written = this.#write(calendar, name, parseCalendarObject(body));
      return send(resource ? 204 : 201, '', { etag: written!.etag });
    }
    return send(405);
  }

  #collection(
    calendar: FakeCalendar,
    method: string,
    req: IncomingMessage,
    body: string,
    send: (status: number, text?: string, headers?: Record<string, string>) => void,
  ): void {
    const href = `${HOME}${calendar.id}/`;
    const member = (name: string) => `${href}${encodeURIComponent(name)}`;
    if (method === 'PROPFIND') {
      let out = response(
        href,
        `<sync-token>${this.#token(calendar)}</sync-token><resourcetype><collection/><C:calendar/></resourcetype>`,
      );
      if (req.headers.depth === '1') {
        for (const [name, resource] of calendar.resources) {
          out += response(
            member(name),
            `<getetag>${escapeXml(resource.etag)}</getetag><resourcetype/>`,
          );
        }
      }
      return send(207, xml(out));
    }
    if (method !== 'REPORT') return send(405);
    const root = parseXml(body);
    if (root.name === 'sync-collection') {
      const token = textOf(child(root, NS.dav, 'sync-token')) ?? '';
      if (token === '' && this.refuseInitialSync)
        return send(403, '<error xmlns="DAV:"><valid-sync-token/></error>');
      let since = 0;
      if (token !== '') {
        const parsed = /\/sync\/(\d+)-(\d+)$/.exec(token);
        if (!parsed || Number(parsed[1]) !== this.#epoch) {
          return send(403, '<?xml version="1.0"?><error xmlns="DAV:"><valid-sync-token/></error>');
        }
        since = Number(parsed[2]);
      }
      const touched = new Set(
        calendar.log.filter((entry) => entry.seq > since).map((entry) => entry.name),
      );
      let out = '';
      for (const name of token === '' ? calendar.resources.keys() : touched) {
        const resource = calendar.resources.get(name);
        out += resource
          ? response(member(name), `<getetag>${escapeXml(resource.etag)}</getetag>`)
          : `<response><href>${escapeXml(member(name))}</href><status>HTTP/1.1 404 Not Found</status></response>`;
      }
      return send(207, xml(`${out}<sync-token>${this.#token(calendar)}</sync-token>`));
    }
    if (root.name === 'calendar-multiget' || root.name === 'calendar-query') {
      const names =
        root.name === 'calendar-multiget'
          ? children(root, NS.dav, 'href').map((h) =>
              decodeURIComponent(textOf(h)!.split('/').at(-1)!),
            )
          : [...calendar.resources.keys()];
      let out = '';
      for (const name of names) {
        const resource = calendar.resources.get(name);
        out += resource
          ? response(
              member(name),
              `<getetag>${escapeXml(resource.etag)}</getetag><C:calendar-data>${escapeXml(resource.ics)}</C:calendar-data>`,
            )
          : `<response><href>${escapeXml(member(name))}</href><status>HTTP/1.1 404 Not Found</status></response>`;
      }
      return send(207, xml(out));
    }
    send(400);
  }

  // --- Scenario driver -------------------------------------------------------------------------

  #read(calendarId: string, name: string): Component {
    const resource = this.#calendarOf(calendarId).resources.get(name);
    if (!resource) throw new Error(`No fake event ${name}`);
    return parseCalendarObject(resource.ics);
  }

  /** Stores a raw calendar object (as another client wrote it). */
  putRaw(calendarId: string, name: string, ics: string): void {
    this.#write(this.#calendarOf(calendarId), name, parseCalendarObject(ics));
  }

  rawOf(calendarId: string, name: string): string | null {
    return this.#calendarOf(calendarId).resources.get(name)?.ics ?? null;
  }

  driver(): CalendarScenarioDriver {
    const address = this.options.address;
    const ctx = context(address);
    const self = (email: string) => email.toLowerCase() === address.toLowerCase();
    return {
      reset: () => Promise.resolve(this.reset()),
      primaryCalendarId: () => Promise.resolve(this.calendarUrl('home')),
      addCalendar: (input) => {
        const id = `cal${(this.#counter += 1)}`;
        this.#addCalendar(id, input.name, input.accessRole ?? 'owner');
        return Promise.resolve(this.calendarUrl(id));
      },
      addEvent: (calendarId, event: ScenarioEvent) => {
        const uid = `other-${(this.#counter += 1)}-${Date.now()}`;
        const name = `${uid}.ics`;
        const object = newCalendarObject(uid, event, '', ctx);
        const [vevent] = partsOf(object).master ? [partsOf(object).master!] : [];
        vevent!.properties = vevent!.properties.filter((p) => p.name !== 'X-COPHRASE-CLIENT-ID');
        if (event.organizer || event.invitees) {
          vevent!.properties = vevent!.properties.filter(
            (p) => p.name !== 'ORGANIZER' && p.name !== 'ATTENDEE',
          );
          vevent!.properties.push({
            name: 'ORGANIZER',
            params: new Map(),
            value: `mailto:${event.organizer ?? address}`,
          });
          const partstat = {
            needsAction: 'NEEDS-ACTION',
            accepted: 'ACCEPTED',
            declined: 'DECLINED',
            tentative: 'TENTATIVE',
          };
          for (const invitee of event.invitees ?? []) {
            vevent!.properties.push({
              name: 'ATTENDEE',
              params: new Map([['PARTSTAT', [partstat[invitee.response ?? 'needsAction']]]]),
              value: `mailto:${invitee.email}`,
            });
          }
        }
        this.#write(this.#calendarOf(calendarId), name, object);
        // The fake records sends for our own writes only.
        if (event.invitees) this.#sent.pop();
        return Promise.resolve(name);
      },
      updateEvent: (calendarId, providerId, patch: ProviderEventPatch) => {
        const object = this.#read(calendarId, providerId);
        applyPatch(partsOf(object).master!, patch, ctx);
        this.#write(this.#calendarOf(calendarId), providerId, object);
        return Promise.resolve();
      },
      deleteEvent: (calendarId, providerId) => {
        this.#write(this.#calendarOf(calendarId), providerId, null);
        return Promise.resolve();
      },
      editOccurrence: (calendarId, masterId, originalStart: ProviderEventTime, patch) => {
        const object = this.#read(calendarId, masterId);
        const master = eventsOf(object, { name: masterId, etag: null, self })[0]!;
        const key = keyOf(originalStart);
        const at = Date.parse('date' in originalStart ? originalStart.date : originalStart.instant);
        const occurrence = (
          occurrencesOf(master, new Date(at - 86_400_000), new Date(at + 86_400_000)) ?? []
        ).find((o) => o.key === key)!;
        const override = overrideFor(object, key, occurrence, ctx);
        applyPatch(override, patch, ctx);
        this.#write(this.#calendarOf(calendarId), masterId, object);
        return Promise.resolve(`${masterId}#${key}`);
      },
      cancelOccurrence: (calendarId, masterId, originalStart) => {
        const object = this.#read(calendarId, masterId);
        excludeOccurrence(object, keyOf(originalStart), ctx);
        this.#write(this.#calendarOf(calendarId), masterId, object);
        return Promise.resolve();
      },
      expireCursors: () => {
        this.#epoch += 1;
        return Promise.resolve();
      },
      throttleNext: (count, retryAfterMs) => {
        this.#throttle = { count, retryAfterMs };
        return Promise.resolve();
      },
      loseNextResponse: () => {
        this.#loseNext = true;
        return Promise.resolve();
      },
      completeConferences: () => Promise.resolve(),
      inspect: (calendarId, providerId) => {
        const name = providerId.split('#')[0]!;
        const resource = this.#calendarOf(calendarId).resources.get(name);
        if (!resource) return Promise.resolve(null);
        const events = eventsOf(parseCalendarObject(resource.ics), {
          name,
          etag: resource.etag,
          self,
        });
        return Promise.resolve(events.find((e) => e.providerId === providerId) ?? null);
      },
      sentUpdates: () => Promise.resolve([...this.#sent]),
    };
  }
}
