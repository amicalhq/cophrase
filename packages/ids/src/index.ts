// SPDX-License-Identifier: Apache-2.0

// TypeID identifiers: `<prefix>_<UUIDv7 in Crockford base32>`, stored as text.
import { typeid, TypeID } from 'typeid-js';
import { z } from 'zod';

/** The entity prefixes of the packages in this repository. A module can add its own (`ExtraIdPrefixes`). */
export const ID_PREFIXES = {
  user: 'usr',
  session: 'ses',
  organization: 'org',
  member: 'mem',
  command: 'cmd',
  job: 'job',
  secret: 'sec',
  blob: 'blb',
  domainEvent: 'evt',
  notification: 'ntf',
  demoNote: 'dmn',
  mailbox: 'mbx',
  sendAsAlias: 'sas',
  syncState: 'syn',
  providerSubscription: 'psb',
  label: 'lbl',
  thread: 'thr',
  message: 'msg',
  attachment: 'att',
  oauthClient: 'oac',
  oauthFlow: 'oaf',
  view: 'vw',
  senderPreference: 'spr',
  /** A per-user avatar map entry (person photos). */
  avatarAddress: 'ava',
  unsubscribe: 'uns',
  writebackOp: 'wbo',
  undoGroup: 'udg',
  contact: 'cnt',
  draft: 'drf',
  signature: 'sig',
  template: 'tpl',
  upload: 'upl',
  calendar: 'cal',
  calendarEvent: 'cev',
  calendarEventOp: 'ceo',
  calendarInvite: 'civ',
  aiProvider: 'aip',
  aiSkill: 'skl',
  rule: 'rul',
  aiRun: 'run',
  aiUsage: 'aiu',
  aiProposal: 'prp',
  aiBrief: 'brf',
  aiMemory: 'amr',
  embeddingModel: 'emd',
  webhookEndpoint: 'awh',
  webhookSubscription: 'aws',
} as const;

/**
 * Id prefixes for the entities of an extension module, added by declaration merging:
 *
 *   declare module '@cophrase/ids' { interface ExtraIdPrefixes { widget: 'wdg' } }
 *
 * Empty unless a module adds to it, so `IdPrefix` is the built-in prefixes alone. Types only:
 * `newId`, `isId` and `idSchema` take the added prefixes; `idPrefix` names only the built-in ones.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- extended by declaration merging
export interface ExtraIdPrefixes {}

export type BuiltInIdPrefix = (typeof ID_PREFIXES)[keyof typeof ID_PREFIXES];
export type IdPrefix = BuiltInIdPrefix | ExtraIdPrefixes[keyof ExtraIdPrefixes];

/** A TypeID string for one prefix, e.g. `Id<'org'>` is `org_…`. */
export type Id<P extends IdPrefix = IdPrefix> = `${P}_${string}`;

const BUILT_IN = new Set<string>(Object.values(ID_PREFIXES));

export function newId<P extends IdPrefix>(prefix: P): Id<P> {
  return typeid(prefix).toString() as Id<P>;
}

/** A TypeID for a given UUID (for ids derived from other data, e.g. a hash). */
export function idFromUuid<P extends IdPrefix>(prefix: P, uuid: string): Id<P> {
  return TypeID.fromUUID(prefix, uuid).toString() as Id<P>;
}

export function isId<P extends IdPrefix>(value: unknown, prefix: P): value is Id<P> {
  if (typeof value !== 'string' || !value.startsWith(`${prefix}_`)) return false;
  try {
    return TypeID.fromString(value).getType() === prefix;
  } catch {
    return false;
  }
}

/** The prefix of a TypeID with a built-in prefix, or undefined. */
export function idPrefix(value: string): BuiltInIdPrefix | undefined {
  try {
    const type = TypeID.fromString(value).getType();
    return BUILT_IN.has(type) ? (type as BuiltInIdPrefix) : undefined;
  } catch {
    return undefined;
  }
}

/** The UUID version of a TypeID: 7 for `newId`, 8 for ids derived with `idFromUuid`. */
export function idVersion(value: Id): number {
  return Number.parseInt(TypeID.fromString(value).toUUID().charAt(14), 16);
}

/** Creation time encoded in the UUIDv7. */
export function idTimestamp(value: Id): Date {
  const hex = TypeID.fromString(value).toUUID().replaceAll('-', '').slice(0, 12);
  return new Date(Number.parseInt(hex, 16));
}

export function idSchema<P extends IdPrefix>(prefix: P) {
  return z.custom<Id<P>>((value) => isId(value, prefix), {
    message: `Expected a ${prefix}_ identifier`,
  });
}
