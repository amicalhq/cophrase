// SPDX-License-Identifier: AGPL-3.0-only

import {
  MessageBody,
  OAuthClientsResponse,
  OAuthStartResponse,
  SearchResponse,
  ThreadCountResponse,
  ThreadDetail,
  ThreadListResponse,
  ThreadAnchorResponse,
  ThreadPositionResponse,
  ThreadRankResponse,
  type MailView,
  type ViewQueryShape,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { z } from 'zod';
import { queryString, type ApiClient } from '../api.ts';

/**
 * One list: a view, unified across included mailboxes or limited to one mailbox. `mailboxIds`
 * (several mailboxes) and `query` (an inline view query ANDed with the view) let a request list a
 * view, split or filter that lives in another workspace; send at most one of `mailboxId` and
 * `mailboxIds`.
 */
export interface ThreadListSource {
  view: MailView;
  mailboxId?: Id<'mbx'> | undefined;
  mailboxIds?: readonly Id<'mbx'>[] | undefined;
  query?: ViewQueryShape | undefined;
}

export function sourceKey(source: ThreadListSource): string {
  const base = `${source.view}\u0000${source.mailboxId ?? '*'}`;
  if (source.mailboxIds === undefined && source.query === undefined) return base;
  return `${base}\u0000${source.mailboxIds?.join(',') ?? '*'}\u0000${
    source.query ? JSON.stringify(source.query) : ''
  }`;
}

/** The query-string parameters a list request sends for its source. */
export function sourceParams(source: ThreadListSource): Record<string, string | undefined> {
  return {
    view: source.view,
    mailboxId: source.mailboxId,
    mailboxIds:
      source.mailboxIds !== undefined && source.mailboxIds.length > 0
        ? source.mailboxIds.join(',')
        : undefined,
    query: source.query ? JSON.stringify(source.query) : undefined,
  };
}

/** Search parameters (`GET /v1/mail/search`). */
export interface SearchParams {
  q: string;
  mailboxId?: Id<'mbx'> | undefined;
  mailboxIds?: readonly Id<'mbx'>[] | undefined;
  query?: ViewQueryShape | undefined;
  after?: string | undefined;
  limit?: number;
  /**
   * Only the matches the transport already holds, at once (a transport that keeps its own copy
   * of the mail can show them while the full search runs). Other transports ignore it and
   * answer as usual.
   */
  local?: boolean | undefined;
}

/** Options for `threads.anchor`. */
export interface AnchorOptions {
  /**
   * The caller no longer needs the answer (its window was dropped). A merged anchor walks
   * several requests and stops once every caller waiting on it is cancelled.
   */
  cancelled?: () => boolean;
}

/** What thread lists need from the mail API (`createThreadWindows`, the merged lists). */
export interface ThreadListApi {
  threads: Pick<MailApi['threads'], 'list' | 'count' | 'position' | 'anchor' | 'rank'>;
  /**
   * Drops anything read ahead or remembered about the lists (merged lists buffer rows and
   * anchors). Thread windows call it when the feed brings changes.
   */
  invalidate?(): void;
}

export interface MailApi {
  threads: {
    /** `GET /v1/mail/threads`: one sort-key window. */
    list(
      source: ThreadListSource & { after?: string | undefined; limit?: number },
    ): Promise<ThreadListResponse>;
    count(source: ThreadListSource): Promise<z.infer<typeof ThreadCountResponse>>;
    /** Index of a thread in a list, or null when it is not in it. */
    position(source: ThreadListSource, threadId: Id<'thr'>): Promise<number | null>;
    /**
     * The `after` cursor that starts a window at row `index`, for sort-key windows at an
     * arbitrary scroll position (`GET /v1/mail/threads/anchor`); null when `index` lies beyond
     * the end of the list.
     */
    anchor(
      source: ThreadListSource,
      index: number,
      options?: AnchorOptions,
    ): Promise<string | null>;
    /**
     * How many rows of the list sort before `sortKey` (a `threadSortKey`, exclusive), via
     * `GET /v1/mail/threads/rank`. A list merged from several workspaces finds a row's position
     * as the sum of each leg's rank.
     */
    rank(source: ThreadListSource, sortKey: string): Promise<number>;
    get(threadId: Id<'thr'>): Promise<ThreadDetail>;
  };
  messages: {
    body(messageId: Id<'msg'>, remoteImages?: 'block' | 'allow'): Promise<MessageBody>;
  };
  search(params: SearchParams): Promise<SearchResponse>;
  oauth: {
    /**
     * `loginHint`: the account being reconnected (its address), preselected at the provider.
     * `oauthClientId`: one of the caller's saved OAuth clients; the server's own when omitted.
     */
    start(
      provider: 'gmail' | 'microsoft',
      client: 'desktop' | 'web',
      options?: { loginHint?: string; oauthClientId?: Id<'oac'> },
    ): Promise<z.infer<typeof OAuthStartResponse>>;
    /** The caller's saved OAuth clients and the scopes a link requests. */
    clients(): Promise<OAuthClientsResponse>;
  };
  /** Server paths for blob routes; turn them into loadable URLs with `transport.blobUrl`. */
  blobs: {
    attachment(attachmentId: Id<'att'>): string;
    inline(messageId: Id<'msg'>, contentId: string): string;
  };
}

export function createMailApi(api: ApiClient): MailApi {
  return {
    threads: {
      list({ after, limit, ...source }) {
        return api.request(
          ThreadListResponse,
          'GET',
          `/v1/mail/threads${queryString({ ...sourceParams(source), after, limit })}`,
        );
      },
      count(source) {
        return api.request(
          ThreadCountResponse,
          'GET',
          `/v1/mail/threads/count${queryString(sourceParams(source))}`,
        );
      },
      async rank(source, sortKey) {
        const result = await api.request(
          ThreadRankResponse,
          'GET',
          `/v1/mail/threads/rank${queryString({ ...sourceParams(source), sortKey })}`,
        );
        return result.rank;
      },
      async position(source, threadId) {
        const result = await api.request(
          ThreadPositionResponse,
          'GET',
          `/v1/mail/threads/position${queryString({ ...sourceParams(source), threadId })}`,
        );
        return result.index;
      },
      async anchor(source, index) {
        const result = await api.request(
          ThreadAnchorResponse,
          'GET',
          `/v1/mail/threads/anchor${queryString({ ...sourceParams(source), index })}`,
        );
        return result.cursor;
      },
      get(threadId) {
        return api.request(ThreadDetail, 'GET', `/v1/mail/threads/${threadId}`);
      },
    },
    messages: {
      body(messageId, remoteImages = 'block') {
        return api.request(
          MessageBody,
          'GET',
          `/v1/mail/messages/${messageId}/body${queryString({ remoteImages })}`,
        );
      },
    },
    search({ q, mailboxId, mailboxIds, query, after, limit, local }) {
      const scope = sourceParams({ view: 'all', mailboxId, mailboxIds, query });
      return api.request(
        SearchResponse,
        'GET',
        `/v1/mail/search${queryString({
          q,
          mailboxId: scope.mailboxId,
          mailboxIds: scope.mailboxIds,
          query: scope.query,
          after,
          limit,
          local: local ? '1' : undefined,
        })}`,
      );
    },
    oauth: {
      start(provider, client, options) {
        return api.request(OAuthStartResponse, 'POST', `/v1/mail/oauth/${provider}/start`, {
          client,
          ...(options?.loginHint ? { loginHint: options.loginHint } : {}),
          ...(options?.oauthClientId ? { oauthClientId: options.oauthClientId } : {}),
        });
      },
      clients() {
        return api.request(OAuthClientsResponse, 'GET', '/v1/mail/oauth/clients');
      },
    },
    blobs: {
      attachment: (attachmentId) => `/v1/mail/blobs/attachments/${attachmentId}`,
      inline: (messageId, contentId) =>
        `/v1/mail/blobs/messages/${messageId}/cid/${encodeURIComponent(contentId)}`,
    },
  };
}
