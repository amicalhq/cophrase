# @cophrase/client

Client side of the CoPhrase API: transports, a typed API wrapper and a TanStack DB sync
adapter over the change feed. Wire types come from `@cophrase/contracts`.

## Transports

- `createHttpTransport(baseUrl)`: HTTP. `fetch` with `credentials: 'include'` and a
  request timeout (default 30 s) reported as `TransportError`,
  server events over one shared `EventSource` on `/v1/events`, `blobUrl(path)` returns an
  absolute HTTP URL. It also implements `onConnection`, so the sync adapter pulls the feed
  whenever the event stream (re)opens.
- `new MessagePortTransport({ requests, events? })`: the desktop app's renderer. The message
  protocol (version 1) is documented in `src/message-port-transport.ts`: client-chosen
  request ids (a random per-instance prefix plus a counter), `response`/`error` replies, and `event` messages pushed by the server on the
  event port. `blobUrl('/v1/x/y')` returns `cophrase://x/y`.

## API

`createApiClient(transport)` exposes `commands.send`, `changes.read`, `snapshot.read`,
`capabilities.get` and `session.get` (organization and readable scopes). Responses are parsed with the contract schemas. Error bodies, malformed
responses and network failures throw `ApiClientError` (`code` is an `ErrorCode`, `network`
or `invalid_response`). A rejected command is returned as a verdict, not thrown.

## Sync adapter

`createSyncedCollection(config)` (or `syncedCollectionOptions` for `createCollection`)
keeps one entity in an in-memory TanStack DB collection:

1. Subscribes to server events, then snapshots every scope (all pages) and applies the rows
   in one sync transaction.
2. Follows `/v1/changes` from the lowest watermark on a `changes` event, when the event
   stream reopens, and on a poll interval.
3. Applies upserts only when their revision is newer and deletes at an equal or newer
   revision; deletes leave a tombstone (cleared on every snapshot, capped at 10 000).
4. Re-snapshots on `410 cursor_expired` and when a loaded scope is revoked. An empty scope
   list is ready with no rows and never reads the feed.
5. Failed cycles back off exponentially; while a retry is scheduled, events, stream
   reopens and polls do not start a cycle (explicit pulls and mutations still do). A
   watchdog abandons a cycle that hangs (default 120 s).
6. `insert`/`update`/`delete` send commands with client-generated `cmd_` ids (retried
   idempotently on network failure), wait until the feed has caught up with the
   command's `seq`, and throw on rejection so the optimistic change rolls back. Changes
   carrying this client's `commandId` are echoes: reconciled, never reported to
   `onRemoteChange`.

`collection.utils.status` is a small store (`connecting`, `live`, `offline`, `resyncing`)
for connection UI. `@cophrase/client/testing` exports `FakeServer`, an in-memory
implementation of the contract used by the unit and browser tests.

Watermarks and change cursors are compared as bigints; the contracts define both as
numerically comparable `Seq` strings.

Persistence is out of scope here: collections are in memory only.

### TanStack DB APIs used

- `createCollection`, `CollectionConfig` (`getKey`, `id`, `gcTime`, `startSync`,
  `onInsert`/`onUpdate`/`onDelete`, `utils`).
- `SyncConfig.sync` with `begin({ snapshot: true })` (replace all synced rows), `begin()`,
  `write` (`insert`/`update` with full rows, `delete` by key), `commit`, `markReady`,
  `reportError`, `reportHealthy`, cleanup function; `rowUpdateMode: 'full'`.
- Transaction `mutations` (`modified`, `original`, `changes`) in mutation handlers, and
  `transaction.when('settled')` in callers.
- In apps: `useLiveQuery({ query })` from `@tanstack/react-db` with `from`/`orderBy`.
