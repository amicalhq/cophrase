// SPDX-License-Identifier: AGPL-3.0-only

// A local HTTP endpoint standing in for every webhook target. It records each request (method,
// path, headers, body) and answers from a script: a status, a redirect, a slow answer, a large
// body, or no answer at all until closed. Listens on 127.0.0.1 with a free port; no network
// beyond the loopback.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ReceivedWebhook {
  method: string;
  /** The path with its query string. */
  path: string;
  /** Lowercased header names. */
  headers: Record<string, string>;
  body: string;
  receivedAt: number;
}

export interface FakeWebhookResponse {
  /** Default 200. */
  status?: number;
  headers?: Record<string, string>;
  /** Default `{}` for 2xx, empty otherwise. */
  body?: string;
  /** Answer a body of this many bytes (a response the client must stop reading). */
  bodyBytes?: number;
  /** Answer `302` with this `Location`. */
  redirect?: string;
  /** Wait this long before answering (a slow target). */
  delayMs?: number;
  /** Never answer; the connection stays open until the client gives up or `close()`. */
  hang?: boolean;
}

interface Rule {
  responses: FakeWebhookResponse[];
  sticky: boolean;
}

export class FakeWebhookReceiver {
  readonly requests: ReceivedWebhook[] = [];
  private readonly rules: Rule[] = [];
  private readonly waiters: { count: number; resolve: () => void }[] = [];
  private readonly open = new Set<ServerResponse>();
  private readonly timers = new Set<NodeJS.Timeout>();

  private readonly server: Server;
  readonly port: number;

  private constructor(server: Server, port: number) {
    this.server = server;
    this.port = port;
  }

  static async start(): Promise<FakeWebhookReceiver> {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const receiver = new FakeWebhookReceiver(server, (server.address() as AddressInfo).port);
    server.on('request', (request: IncomingMessage, response: ServerResponse) => {
      void receiver.handle(request, response);
    });
    return receiver;
  }

  /** `http://127.0.0.1:<port><path>`. */
  url(path = '/hook'): string {
    return `http://127.0.0.1:${this.port}${path}`;
  }

  /** Answer the next request once. */
  reply(response: FakeWebhookResponse): this {
    return this.add([response], false);
  }

  /** Answer the next requests in order, one each. */
  replies(...responses: FakeWebhookResponse[]): this {
    return this.add(responses, false);
  }

  /** Answer every request (after any once-replies scripted before it are used). */
  always(response: FakeWebhookResponse): this {
    return this.add([response], true);
  }

  /** Requests to one path (all when omitted). */
  received(path?: string): ReceivedWebhook[] {
    return path === undefined ? [...this.requests] : this.requests.filter((r) => r.path === path);
  }

  /** Resolves once `count` requests in total have arrived; rejects after `timeoutMs`. */
  waitFor(count: number, timeoutMs = 5_000): Promise<void> {
    if (this.requests.length >= count) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`FakeWebhookReceiver: ${this.requests.length} of ${count} requests`));
      }, timeoutMs);
      this.waiters.push({
        count,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      });
    });
  }

  /** Forgets requests and scripts. */
  reset(): void {
    this.requests.length = 0;
    this.rules.length = 0;
  }

  /** Stops listening and drops hanging or delayed answers. */
  async close(): Promise<void> {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const response of this.open) response.destroy();
    this.open.clear();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private add(responses: FakeWebhookResponse[], sticky: boolean): this {
    if (responses.length === 0) throw new Error('Script at least one response');
    this.rules.push({ responses: [...responses], sticky });
    return this;
  }

  private next(): FakeWebhookResponse {
    for (const rule of this.rules) {
      if (rule.responses.length === 0) continue;
      if (rule.sticky) return rule.responses[0]!;
      return rule.responses.shift()!;
    }
    return {};
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value;
    }
    this.requests.push({
      method: request.method ?? '',
      path: request.url ?? '',
      headers,
      body: Buffer.concat(chunks).toString('utf8'),
      receivedAt: Date.now(),
    });
    for (const waiter of this.waiters.filter((w) => this.requests.length >= w.count)) {
      this.waiters.splice(this.waiters.indexOf(waiter), 1);
      waiter.resolve();
    }
    const scripted = this.next();
    this.open.add(response);
    response.once('close', () => this.open.delete(response));
    if (scripted.hang) return;
    const answer = () => {
      if (response.destroyed) return;
      if (scripted.redirect !== undefined) {
        response.writeHead(302, { location: scripted.redirect, ...scripted.headers });
        response.end();
        return;
      }
      const status = scripted.status ?? 200;
      const body =
        scripted.bodyBytes !== undefined
          ? 'x'.repeat(scripted.bodyBytes)
          : (scripted.body ?? (status >= 200 && status < 300 ? '{}' : ''));
      response.writeHead(status, { 'content-type': 'application/json', ...scripted.headers });
      response.end(body);
    };
    if (!scripted.delayMs) {
      answer();
      return;
    }
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      answer();
    }, scripted.delayMs);
    this.timers.add(timer);
  }
}

/**
 * A `webhook-signature` value per the Standard Webhooks specification: `v1,` and the base64
 * HMAC-SHA256 of `<id>.<timestamp>.<body>`, keyed with the base64-decoded part of the secret
 * after `whsec_` (written independently of the sender's code, as a receiver would).
 */
export function webhookSignature(
  secret: string,
  id: string,
  timestamp: string | number,
  body: string,
): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const mac = createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
  return `v1,${mac}`;
}

/** Whether a received request carries a valid signature for `secret`. */
export function verifyWebhookSignature(request: ReceivedWebhook, secret: string): boolean {
  const id = request.headers['webhook-id'];
  const timestamp = request.headers['webhook-timestamp'];
  const signature = request.headers['webhook-signature'];
  if (!id || !timestamp || !signature) return false;
  const expected = Buffer.from(webhookSignature(secret, id, timestamp, request.body));
  // The header may list several space-separated signatures (during a key rotation).
  return signature.split(' ').some((candidate) => {
    const actual = Buffer.from(candidate);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  });
}
