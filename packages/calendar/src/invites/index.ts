// SPDX-License-Identifier: AGPL-3.0-only

// Invitations from mail: the `calendar.invites` job, verification and linking, the invite card,
// RSVP routing and "Add to calendar".
export {
  addClientId,
  eventRespondPayload,
  inviteCommands,
  plainEventInput,
  type InviteCommandDeps,
} from './commands.ts';
export {
  canSendImip,
  decideInvite,
  inviteDetail,
  loadInvite,
  writableCalendars,
  type InviteCapabilities,
  type InviteDecision,
  type LoadedInvite,
} from './detail.ts';
export { imipReplyRequest, type ImipReplyRequest, type ImipReplySender } from './imip.ts';
export {
  INVITE_LOOKBACK_DAYS,
  createInvitesJob,
  inviteFromProviderEvent,
  invitesIngestHandler,
  type InvitesJob,
} from './job.ts';
export {
  CALENDAR_INVITES_MODULE_ID,
  calendarInviteEntity,
  createCalendarInvitesModule,
  type CalendarInvitesComposition,
  type CalendarInvitesOptions,
} from './module.ts';
export {
  CALENDAR_INVITES_ACTOR,
  findLinkedEvent,
  relinkInvite,
  storeInvite,
  toCalendarInvite,
  type InviteContent,
  type InviteRow,
} from './store.ts';
export {
  normalizeAddress,
  verifyInvite,
  type UnverifiedReason,
  type Verification,
} from './verify.ts';
