// SPDX-License-Identifier: AGPL-3.0-only

// iTIP for invitations found in mail: a bounded reader for untrusted parts and the iMIP REPLY
// builder. Pure code: no database, no network.
export { ICS_LIMITS, lex, parseContentLine, type IcsRefusal } from './lexer.ts';
export { canonicalIcs } from './canonical.ts';
export {
  TEXT_LIMITS,
  calAddress,
  cleanLine,
  cleanText,
  decodeText,
  parseItip,
  recurrenceIdFromText,
  recurrenceIdText,
  type InviteAttendee,
  type InvitePerson,
  type ItipRefusal,
  type ParsedInvite,
  type ParseOptions,
  type ParseResult,
  type RecurrenceId,
} from './parse.ts';
export {
  IMIP_PRODID,
  ImipReplyError,
  buildImipReply,
  escapeText,
  foldLine,
  quoteParam,
  replySubject,
  type ImipReplyInput,
} from './reply.ts';
