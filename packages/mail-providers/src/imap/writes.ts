// SPDX-License-Identifier: AGPL-3.0-only

// IMAP writes: flags with `UID STORE`, moves with `UID MOVE` or `UID COPY` + `\Deleted` +
// `UID EXPUNGE`, on the adapter's own write connection (so a keypress never waits behind a sync
// FETCH). The connection shares the adapter's `MessageIndex` with sync.
//
// Safety invariants (each one is relied on below and named where it is):
//
// I1 Pinned and verified. Every op names where the engine last saw the message:
//    (folder, UIDVALIDITY, UID, Message-ID). Before any STORE, COPY, MOVE or EXPUNGE the folder
//    is selected read-write and its current UIDVALIDITY compared with the pin, and the pinned UID
//    is fetched (`UID FETCH <uid> (FLAGS BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])`). The UID is
//    used only when its Message-ID is the pinned one; IDs that need more than the Message-ID to
//    tell copies apart (`<id>#hash8` duplicates, `sha256:` IDs without a Message-ID) are verified
//    on their full content identity. A command never names a UID that was not verified in the
//    same selected session.
// I2 Re-resolve or gone. On a UIDVALIDITY or Message-ID mismatch the message is looked up again
//    in the pinned folder only (`UID SEARCH HEADER Message-ID`, then the identity check). When it
//    is not there the target is `gone`; nothing else in the folder is touched.
// I3 Expunge only our UIDs. The only expunge sent is `UID EXPUNGE <set>` (commands.ts), and the
//    set is exactly the source UIDs that were verified, copied and flagged `\Deleted` by this
//    call. A bare `EXPUNGE` is never sent, so another client's `\Deleted` mail survives. Without
//    UIDPLUS there is no `UID EXPUNGE`, so the COPY path is not used at all: without MOVE and
//    UIDPLUS moves are disabled (`capabilities.move = false`).
// I4 No loss, and no duplicate when the caller persists `prepareWrites`. Only a tagged OK counts
//    as success (commands.ts). The source is flagged `\Deleted` only after a copy made for this
//    op exists, and expunged only after that. A retry after a crash between COPY and UID EXPUNGE
//    skips the COPY only for exactly one message at or above the destination UIDNEXT captured
//    before the first attempt (`destinationBound`) with the verified source's content hash; any
//    other match (older duplicates, other clients' copies, another body under the Message-ID,
//    ambiguity, no bound) copies again, so the worst case is a duplicate, never a loss. A socket
//    drop after a COPY landed but before its answer can also duplicate. `UID MOVE` is atomic; a
//    retried move whose source UID is gone reports one copy above the bound in the destination,
//    else `gone`, and expunges nothing.
// I5 Destination UIDs from COPYUID when the server reports them; otherwise from a Message-ID
//    search limited to `UID >= UIDNEXT` captured (STATUS) before the copy or move, so an older
//    copy with the same Message-ID is never mistaken for the new one.
// I6 The index follows the writes: a moved message's source (folder, UID) is forgotten and its
//    destination recorded, so sync's `placementsOf` stays correct.
// I7 Servers with Gmail's extensions (X-GM-EXT-1) are read-only here: folders there are labels,
//    and a COPY/EXPUNGE would change labels, not folders. Every write answers `not_supported`.
import type { ImapFlow, MailboxObject } from 'imapflow';
import { ProviderError } from '../adapter.ts';
import type {
  PinnedPlacement,
  ProviderMessage,
  ProviderWriteState,
  WriteItemResult,
  WriteOp,
  WriteResult,
  WriteTarget,
} from '../adapter.ts';
import { uidCopy, uidExpunge, uidMove, uidStore } from './commands.ts';
import { isFolderMissing } from './connection.ts';
import type { ImapConnection, ImapServerFeatures } from './connection.ts';
import { encodeUidSet } from './cursor.ts';
import { HASH_BODY_BYTES, contentHash, parseHeaderFields, searchableMessageId } from './message.ts';

/** The parts of the adapter's MessageIndex that writes read and update. */
export interface WriteIndex {
  record(path: string, uidValidity: string, uid: number, id: string): void;
  forget(path: string, uid: number): void;
  idAt(path: string, uidValidity: string, uid: number): string | undefined;
  locate(id: string): Array<{ folder: string; uid: number; uidValidity: string }>;
}

export interface ImapWriteHooks {
  /** Tests only: runs before a COPY (to simulate a crash before anything was copied). */
  beforeCopy?: () => void | Promise<void>;
  /** Tests only: runs after a COPY and before `\Deleted` + UID EXPUNGE (to simulate a crash). */
  afterCopy?: () => void | Promise<void>;
}

export interface ImapWriteDeps {
  /** The write connection (separate from sync's). */
  connection: ImapConnection;
  index: WriteIndex;
  /** The adapter's metadata FETCH: identities by the adapter's rules, recorded in the index. */
  fetchMetadata(
    client: ImapFlow,
    folder: string,
    mailbox: MailboxObject,
    uids: number[],
  ): Promise<ProviderMessage[]>;
  /** Cross-folder Message-ID search, for targets that arrive without a pin (fills the index). */
  searchForMessage(id: string): Promise<boolean>;
  hooks?: ImapWriteHooks;
}

/** Where a target is expected: its pin, or a placement the index knows. */
interface Expected {
  id: string;
  folder: string;
  uidValidity: string;
  uid: number;
  rfcMessageId: string | null;
}

interface Resolved {
  uids: number[];
  unread: boolean;
  starred: boolean;
}

/** Plain Message-ID identities: the header alone (with the pinned UID) identifies them. */
function headerIdentifies(id: string): boolean {
  return searchableMessageId(id) === id;
}

function notSupported(id: string, why: string): WriteItemResult {
  return { providerMessageId: id, status: 'error', error: new ProviderError('not_supported', why) };
}

function failed(id: string, error: ProviderError): WriteItemResult {
  return { providerMessageId: id, status: 'error', error };
}

/**
 * The pinned folder itself is gone (SELECT refused, LIST does not show it): its messages are
 * gone from there. Any other `not_found` raised inside the session (a FETCH or SEARCH answered
 * NO) is not proof of anything, so it becomes a transient failure and the retry re-verifies.
 */
function folderGone(error: unknown): boolean {
  if (isFolderMissing(error)) return true;
  if (error instanceof ProviderError && error.code === 'not_found')
    throw new ProviderError('provider', error.message);
  throw error;
}

function validBound(
  bound: { uidValidity: string; uidNext: string } | undefined,
  uidValidity: string,
): number | undefined {
  return bound && bound.uidValidity === uidValidity && /^\d+$/.test(bound.uidNext)
    ? Number(bound.uidNext)
    : undefined;
}

/** Content hashes (the identity hash of message.ts) of `uids` in the selected folder. */
async function hashesAt(client: ImapFlow, uids: number[]): Promise<Map<number, string>> {
  if (uids.length === 0) return new Map();
  const fetched = await client.fetchAll(
    encodeUidSet(uids),
    {
      uid: true,
      envelope: true,
      internalDate: true,
      bodyParts: [{ key: 'TEXT', start: 0, maxLength: HASH_BODY_BYTES }],
    },
    { uid: true },
  );
  return new Map(fetched.map((m) => [m.uid, contentHash(m)]));
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = groups.get(k);
    if (list) list.push(item);
    else groups.set(k, [item]);
  }
  return groups;
}

export function createImapWrites(deps: ImapWriteDeps) {
  const { connection, index } = deps;

  const features = (): Promise<ImapServerFeatures> => connection.detectFeatures();

  /**
   * The pin, or (reads only: getWriteState) the first placement the index knows, searching every
   * folder if needed. Writes never get here without a pin (placeTargets).
   */
  async function expectedOf(target: WriteTarget): Promise<Expected | null> {
    const id = target.providerMessageId;
    const pin = target.placement;
    if (pin) {
      const uid = Number(pin.uid);
      if (!Number.isSafeInteger(uid) || uid <= 0 || !/^\d+$/.test(pin.uidValidity)) return null;
      return {
        id,
        folder: pin.folderProviderId,
        uidValidity: pin.uidValidity,
        uid,
        rfcMessageId: pin.rfcMessageId,
      };
    }
    let known = index.locate(id)[0];
    if (!known && (await deps.searchForMessage(id))) known = index.locate(id)[0];
    if (!known) return null;
    return { id, ...known, rfcMessageId: searchableMessageId(id) };
  }

  /**
   * Finds each expected message in the selected folder (I1, I2). Returns the verified UIDs and
   * flags per ID; IDs not found are absent.
   */
  async function resolveIn(
    client: ImapFlow,
    folder: string,
    mailbox: MailboxObject,
    expected: Expected[],
  ): Promise<Map<string, Resolved>> {
    const uidValidity = String(mailbox.uidValidity);
    const found = new Map<string, Resolved>();
    const sameEpoch = expected.filter((e) => e.uidValidity === uidValidity);

    // Fast path for plain Message-IDs: the pinned UID's Message-ID header.
    const byHeader = sameEpoch.filter((e) => headerIdentifies(e.id));
    if (byHeader.length > 0) {
      const fetched = await client.fetchAll(
        encodeUidSet(byHeader.map((e) => e.uid)),
        { uid: true, flags: true, headers: ['message-id'] },
        { uid: true },
      );
      const atUid = new Map(fetched.map((m) => [m.uid, m]));
      for (const e of byHeader) {
        const message = atUid.get(e.uid);
        if (!message) continue;
        if (parseHeaderFields(message.headers).messageId !== e.id) continue;
        const flags = message.flags ?? new Set<string>();
        found.set(e.id, {
          uids: [e.uid],
          unread: !flags.has('\\Seen'),
          starred: flags.has('\\Flagged'),
        });
        index.record(folder, uidValidity, e.uid, e.id);
      }
    }

    // Duplicates and hash IDs: the pinned UID's full identity.
    const byContent = sameEpoch.filter((e) => !headerIdentifies(e.id));
    if (byContent.length > 0) {
      const messages = await deps.fetchMetadata(
        client,
        folder,
        mailbox,
        byContent.map((e) => e.uid),
      );
      for (const e of byContent) {
        const message = messages.find(
          (m) =>
            m.providerMessageId === e.id &&
            m.placements.some((p) => p.folderProviderId === folder && p.uid === String(e.uid)),
        );
        if (message)
          found.set(e.id, { uids: [e.uid], unread: message.unread, starred: message.starred });
      }
    }

    // Mismatch (other UIDVALIDITY, UID gone or naming another message): drop the stale index
    // entry and look the message up again in this folder only.
    for (const e of expected) {
      if (found.has(e.id)) continue;
      if (index.idAt(folder, e.uidValidity, e.uid) === e.id) index.forget(folder, e.uid);
      const relocated = await searchIn(client, folder, mailbox, e.id);
      if (relocated) found.set(e.id, relocated);
    }
    return found;
  }

  /**
   * The UIDs of `id` in the selected folder by Message-ID search and identity check, limited to
   * UIDs at or above `fromUid` when given (I5). Null when it is not there.
   */
  async function searchIn(
    client: ImapFlow,
    folder: string,
    mailbox: MailboxObject,
    id: string,
    fromUid?: number,
  ): Promise<Resolved | null> {
    const messageId = searchableMessageId(id);
    // Without a Message-ID only a bounded UID range can be searched (a fresh copy's location).
    if (!messageId && fromUid === undefined) return null;
    const criteria = {
      ...(messageId ? { header: { 'message-id': messageId } } : {}),
      ...(fromUid !== undefined ? { uid: `${fromUid}:*` } : {}),
    };
    const result = await client.search(criteria, { uid: true });
    // `n:*` always matches the highest UID, even below n.
    const uids = (result ? [...result] : []).filter(
      (uid) => fromUid === undefined || uid >= fromUid,
    );
    if (uids.length === 0) return null;
    const matches = (await deps.fetchMetadata(client, folder, mailbox, uids)).filter(
      (m) => m.providerMessageId === id,
    );
    if (matches.length === 0) return null;
    const matchedUids = matches
      .flatMap((m) =>
        m.placements.filter((p) => p.folderProviderId === folder).map((p) => Number(p.uid)),
      )
      .filter((uid) => uids.includes(uid))
      .sort((a, b) => a - b);
    if (matchedUids.length === 0) return null;
    return { uids: matchedUids, unread: matches[0]!.unread, starred: matches[0]!.starred };
  }

  /**
   * Expected placements per target, or a result for targets that cannot be placed. Writes need
   * a pin (I1): an unpinned target is `invalid_request`, never guessed from the index.
   */
  async function placeTargets(
    targets: WriteTarget[],
  ): Promise<{ expected: Expected[]; results: Map<string, WriteItemResult> }> {
    const expected: Expected[] = [];
    const results = new Map<string, WriteItemResult>();
    for (const target of targets) {
      if (results.has(target.providerMessageId)) continue;
      if (expected.some((e) => e.id === target.providerMessageId)) continue;
      if (!target.placement) {
        results.set(
          target.providerMessageId,
          failed(
            target.providerMessageId,
            new ProviderError('invalid_request', 'IMAP writes need a pinned placement'),
          ),
        );
        continue;
      }
      const e = await expectedOf(target);
      if (e) expected.push(e);
      else
        results.set(target.providerMessageId, {
          providerMessageId: target.providerMessageId,
          status: 'gone',
        });
    }
    return { expected, results };
  }

  async function setFlags(
    op: Extract<WriteOp, { kind: 'set_flags' }>,
    serverFeatures: ImapServerFeatures,
  ): Promise<Map<string, WriteItemResult>> {
    const { expected, results } = await placeTargets(op.targets);
    const add: string[] = [];
    const remove: string[] = [];
    if (op.unread !== undefined) (op.unread ? remove : add).push('\\Seen');
    if (op.starred !== undefined) (op.starred ? add : remove).push('\\Flagged');
    // UNCHANGEDSINCE is only an optimisation (CONDSTORE): a modseq covers every flag, so a
    // MODIFIED answer means "something changed", not "this attribute changed". Those targets fail
    // transiently and the caller's per-attribute compare (getWriteState) runs again.
    const unchangedSince =
      serverFeatures.condstore && op.unchangedSince && /^\d+$/.test(op.unchangedSince)
        ? op.unchangedSince
        : undefined;

    for (const [folder, group] of groupBy(expected, (e) => e.folder)) {
      try {
        await connection.withFolder(
          'STORE',
          folder,
          async (client, mailbox) => {
            const found = await resolveIn(client, folder, mailbox, group);
            const uids = [...found.values()].flatMap((r) => r.uids);
            const modified = new Set<number>();
            if (uids.length > 0) {
              // The first STORE carries UNCHANGEDSINCE; it bumps the modseq itself, so the second
              // (the other direction) runs without it on the UIDs that were not MODIFIED.
              let guard = unchangedSince;
              for (const [direction, flags] of [
                ['add', add],
                ['remove', remove],
              ] as const) {
                if (flags.length === 0) continue;
                const pending = uids.filter((uid) => !modified.has(uid));
                if (pending.length === 0) break;
                for (const uid of await uidStore(client, pending, direction, flags, guard))
                  modified.add(uid);
                guard = undefined;
              }
            }
            for (const e of group) {
              const r = found.get(e.id);
              if (!r) results.set(e.id, { providerMessageId: e.id, status: 'gone' });
              else if (r.uids.some((uid) => modified.has(uid)))
                results.set(
                  e.id,
                  failed(e.id, new ProviderError('provider', 'IMAP flags changed since compare')),
                );
              else results.set(e.id, { providerMessageId: e.id, status: 'ok' });
            }
          },
          'write',
        );
      } catch (error) {
        // The pinned folder no longer exists: its messages are gone from there (I2).
        if (folderGone(error))
          for (const e of group) results.set(e.id, { providerMessageId: e.id, status: 'gone' });
      }
    }
    return results;
  }

  /** Destination UIDVALIDITY and UIDNEXT, captured before COPY/MOVE (I5). */
  async function destinationStatus(
    destination: string,
  ): Promise<{ uidValidity: string; uidNext: number }> {
    const status = await connection
      .run('STATUS', (client) => client.status(destination, { uidValidity: true, uidNext: true }))
      .catch(async (error: unknown) => {
        if (!(error instanceof ProviderError)) throw error;
        if (error.code === 'not_found') return false as const;
        // Servers answer STATUS on a missing folder with a plain NO: tell that from a failure.
        if (error.code === 'provider') {
          const listed = await connection.run('LIST', (client) => client.list());
          if (!listed.some((f) => f.path === destination)) return false as const;
        }
        throw error;
      });
    if (!status || status.uidValidity === undefined || status.uidNext === undefined)
      throw new ProviderError('missing_target', 'IMAP destination folder not found');
    return { uidValidity: String(status.uidValidity), uidNext: status.uidNext };
  }

  /**
   * Looks for each ID in the destination (optionally only at or above `fromUid`). With
   * `unique`, an ID matching more than one UID is left out (ambiguous).
   */
  async function findInDestination(
    destination: string,
    ids: string[],
    fromUid?: number,
    unique = false,
  ): Promise<Map<string, PinnedPlacement>> {
    const placed = new Map<string, PinnedPlacement>();
    if (ids.length === 0) return placed;
    await connection.withFolder('SEARCH', destination, async (client, mailbox) => {
      for (const id of ids) {
        const found = await searchIn(client, destination, mailbox, id, fromUid);
        if (!found || (unique && found.uids.length !== 1)) continue;
        placed.set(id, {
          folderProviderId: destination,
          uidValidity: String(mailbox.uidValidity),
          uid: String(found.uids[0]),
          rfcMessageId: searchableMessageId(id),
        });
      }
    });
    return placed;
  }

  async function move(
    op: Extract<WriteOp, { kind: 'move' }>,
    serverFeatures: ImapServerFeatures,
  ): Promise<Map<string, WriteItemResult>> {
    const ids = [...new Set(op.targets.map((t) => t.providerMessageId))];
    // I3: without UIDPLUS there is no safe COPY fallback; without MOVE as well, no moves.
    const useMove = serverFeatures.move;
    if (!useMove && !serverFeatures.uidplus)
      return new Map(
        ids.map((id) => [id, notSupported(id, 'IMAP server has neither MOVE nor UIDPLUS')]),
      );
    const destination = op.toFolderProviderId;
    const { expected, results } = await placeTargets(op.targets);
    for (const e of expected) {
      if (e.folder !== op.fromFolderProviderId)
        results.set(
          e.id,
          failed(e.id, new ProviderError('invalid_request', 'IMAP move pin is not its source')),
        );
    }
    const movable = expected.filter((e) => !results.has(e.id));
    if (movable.length === 0) return results;
    if (op.fromFolderProviderId === destination) {
      for (const e of movable) results.set(e.id, { providerMessageId: e.id, status: 'ok' });
      return results;
    }

    let target: { uidValidity: string; uidNext: number };
    try {
      target = await destinationStatus(destination);
    } catch (error) {
      if (!(error instanceof ProviderError) || error.code !== 'missing_target') throw error;
      for (const e of movable) results.set(e.id, failed(e.id, error));
      return results;
    }

    // I4: on the COPY path, the op's own copy from a crashed earlier attempt is not copied
    // again; its source is only expunged. "Own" means: exactly one message at or above the
    // destination UIDNEXT captured before the first attempt (`destinationBound`, same
    // UIDVALIDITY) whose content hash equals the verified source's. A copy below the bound
    // existed before the op (a duplicate, another client's copy) and never counts; another body
    // under the same Message-ID never counts; without a bound, or when ambiguous, the message is
    // copied again. So the source is expunged only once a copy made for this op exists.
    const bound = validBound(op.destinationBound, target.uidValidity);
    const candidates = new Map<string, Array<{ uid: number; hash: string }>>();
    if (!useMove && bound !== undefined) {
      await connection.withFolder('SEARCH', destination, async (client) => {
        for (const e of movable) {
          const messageId = searchableMessageId(e.id);
          const result = await client.search(
            { uid: `${bound}:*`, ...(messageId ? { header: { 'message-id': messageId } } : {}) },
            { uid: true },
          );
          // `n:*` always matches the highest UID, even below n.
          const uids = (result ? [...result] : []).filter((uid) => uid >= bound);
          const hashes = await hashesAt(client, uids);
          candidates.set(
            e.id,
            uids.flatMap((uid) => (hashes.has(uid) ? [{ uid, hash: hashes.get(uid)! }] : [])),
          );
        }
      });
    }

    const source = op.fromFolderProviderId;
    const placements = new Map<string, PinnedPlacement>();
    /** Moved or copied, but the destination UID was not reported. */
    const unplaced: string[] = [];
    /** Not in the source: a retry after success, or gone. */
    const missing: string[] = [];
    try {
      await connection.withFolder(
        useMove ? 'MOVE' : 'COPY',
        source,
        async (client, mailbox) => {
          // The connection runs this again after a dropped socket: start from scratch. A drop
          // after the COPY landed but before its answer arrived copies again on that second run:
          // a duplicate, never a loss (I4).
          missing.length = 0;
          unplaced.length = 0;
          placements.clear();
          const found = await resolveIn(client, source, mailbox, movable);
          for (const e of movable) if (!found.has(e.id)) missing.push(e.id);
          // Every UID the commands below name was verified in this selected session (I1).
          const sourceUids = movable.flatMap((e) => found.get(e.id)?.uids ?? []);
          if (sourceUids.length === 0) return;

          const alreadyThere = new Map<string, PinnedPlacement>();
          if (!useMove && bound !== undefined) {
            const sourceHashes = await hashesAt(client, sourceUids);
            for (const e of movable) {
              const r = found.get(e.id);
              const hash = r ? sourceHashes.get(r.uids[0]!) : undefined;
              const own = (candidates.get(e.id) ?? []).filter((c) => c.hash === hash);
              if (hash === undefined || own.length !== 1) continue;
              alreadyThere.set(e.id, {
                folderProviderId: destination,
                uidValidity: target.uidValidity,
                uid: String(own[0]!.uid),
                rfcMessageId: e.rfcMessageId ?? searchableMessageId(e.id),
              });
            }
          }
          const copyUids = movable
            .filter((e) => found.has(e.id) && !alreadyThere.has(e.id))
            .flatMap((e) => found.get(e.id)!.uids);

          let copyUid: Awaited<ReturnType<typeof uidMove>>['copyUid'] = null;
          if (useMove) {
            ({ copyUid } = await uidMove(client, sourceUids, destination));
          } else {
            await deps.hooks?.beforeCopy?.();
            // A refused COPY throws (commands.ts accepts only a tagged OK), so nothing below runs.
            if (copyUids.length > 0) ({ copyUid } = await uidCopy(client, copyUids, destination));
            await deps.hooks?.afterCopy?.();
            // I3/I4: flag and expunge exactly the verified sources, after the copy succeeded.
            await uidStore(client, sourceUids, 'add', ['\\Deleted']);
            await uidExpunge(client, sourceUids);
          }

          // I6: the sources are gone from this folder.
          for (const uid of sourceUids) index.forget(source, uid);
          for (const e of movable) {
            const r = found.get(e.id);
            if (!r) continue;
            const earlier = alreadyThere.get(e.id);
            if (earlier) {
              placements.set(e.id, earlier);
              continue;
            }
            const destinationUid = r.uids.map((uid) => copyUid?.map.get(uid)).find(Boolean);
            if (copyUid && destinationUid !== undefined)
              placements.set(e.id, {
                folderProviderId: destination,
                uidValidity: copyUid.uidValidity,
                uid: String(destinationUid),
                rfcMessageId: e.rfcMessageId ?? searchableMessageId(e.id),
              });
            else unplaced.push(e.id);
          }
        },
        'write',
      );
    } catch (error) {
      // The source folder is gone: the messages can only be in the destination now.
      if (folderGone(error))
        for (const e of movable) if (!missing.includes(e.id)) missing.push(e.id);
    }

    // I5: no COPYUID → one match above the UIDNEXT captured before the command; when ambiguous
    // the move still happened, reported without a placement.
    const searched = await findInDestination(destination, unplaced, target.uidNext, true);
    // I4: not in the source → a retried move reports its copy in the destination, but only one
    // at or above the bound captured before the first attempt; without a bound it is gone (the
    // next sync of the destination reports it). Nothing is expunged on this path.
    const retried =
      bound !== undefined
        ? await findInDestination(destination, missing, bound, true)
        : new Map<string, PinnedPlacement>();
    for (const [id, p] of [...searched, ...retried]) placements.set(id, p);
    for (const e of movable) {
      const placement = placements.get(e.id);
      if (placement) {
        index.record(destination, placement.uidValidity, Number(placement.uid), e.id);
        results.set(e.id, { providerMessageId: e.id, status: 'ok', placement });
      } else if (unplaced.includes(e.id)) {
        // Moved, location unknown: the next sync of the destination reports it.
        results.set(e.id, { providerMessageId: e.id, status: 'ok' });
      } else {
        results.set(e.id, { providerMessageId: e.id, status: 'gone' });
      }
    }
    return results;
  }

  async function apply(op: WriteOp): Promise<Map<string, WriteItemResult>> {
    const ids = [...new Set(op.targets.map((t) => t.providerMessageId))];
    if (ids.length === 0) return new Map();
    const serverFeatures = await features();
    if (serverFeatures.gmail)
      return new Map(
        ids.map((id) => [id, notSupported(id, 'IMAP writes are off for Gmail; link with Google')]),
      );
    switch (op.kind) {
      case 'set_flags':
        return setFlags(op, serverFeatures);
      case 'move':
        return move(op, serverFeatures);
      case 'add_labels':
      case 'remove_labels':
      case 'trash':
      case 'untrash':
        // Folders are exclusive: labels and trash are moves (to Trash) for IMAP.
        return new Map(ids.map((id) => [id, notSupported(id, `IMAP has no ${op.kind}`)]));
    }
  }

  async function applyChanges(ops: WriteOp[]): Promise<WriteResult[]> {
    const results: WriteResult[] = [];
    // In order: a later op on the same message must see the earlier one's effect.
    for (const op of ops) {
      const items = await apply(op);
      results.push({
        opId: op.id,
        items: op.targets.map(
          (t) =>
            items.get(t.providerMessageId) ?? {
              providerMessageId: t.providerMessageId,
              status: 'gone',
            },
        ),
      });
    }
    return results;
  }

  /**
   * Flags and placements from the pinned folder and every folder the index knows for the message
   * (placementsComplete: false; the caller merges with those folders as covered). Flags come
   * from the first folder holding it, the pinned one first. Messages found nowhere are omitted.
   */
  async function getWriteState(targets: WriteTarget[]): Promise<ProviderWriteState[]> {
    const states = new Map<string, ProviderWriteState>();
    const pinnedFolder = new Map<string, string>();
    const order: string[] = [];
    const expected: Expected[] = [];
    for (const target of targets) {
      const id = target.providerMessageId;
      if (order.includes(id)) continue;
      order.push(id);
      const first = await expectedOf(target);
      if (!first) continue;
      expected.push(first);
      pinnedFolder.set(id, first.folder);
      for (const known of index.locate(id))
        if (known.folder !== first.folder)
          expected.push({ id, ...known, rfcMessageId: first.rfcMessageId });
    }
    for (const [folder, group] of groupBy(expected, (e) => e.folder)) {
      const found = await connection
        .withFolder('FETCH FLAGS', folder, (client, mailbox) =>
          resolveIn(client, folder, mailbox, group),
        )
        .catch((error: unknown) => {
          if (folderGone(error)) return new Map<string, Resolved>();
          throw error;
        });
      for (const [id, r] of found) {
        const state = states.get(id) ?? {
          providerMessageId: id,
          flags: { unread: r.unread, starred: r.starred },
          placements: [],
          placementsComplete: false,
        };
        // Flags from the pinned folder when it holds the message (copies may differ).
        if (pinnedFolder.get(id) === folder) state.flags = { unread: r.unread, starred: r.starred };
        state.placements.push(
          ...r.uids.map((uid) => ({ folderProviderId: folder, uid: String(uid) })),
        );
        states.set(id, state);
      }
    }
    return order.flatMap((id) => {
      const state = states.get(id);
      return state ? [state] : [];
    });
  }

  /**
   * Fills `destinationBound` on every move (I4): the destination's UIDVALIDITY and UIDNEXT now,
   * before anything is copied or moved. The caller persists the op and resends it as is.
   */
  async function prepareWrites(ops: WriteOp[]): Promise<WriteOp[]> {
    const serverFeatures = await features();
    const canMove = !serverFeatures.gmail && (serverFeatures.move || serverFeatures.uidplus);
    const prepared: WriteOp[] = [];
    for (const op of ops) {
      if (!canMove || op.kind !== 'move' || op.destinationBound) {
        prepared.push(op);
        continue;
      }
      const status = await destinationStatus(op.toFolderProviderId).catch((error: unknown) => {
        if (error instanceof ProviderError && error.code === 'missing_target') return null;
        throw error;
      });
      prepared.push(
        status
          ? {
              ...op,
              destinationBound: {
                uidValidity: status.uidValidity,
                uidNext: String(status.uidNext),
              },
            }
          : op,
      );
    }
    return prepared;
  }

  return { applyChanges, getWriteState, prepareWrites };
}
