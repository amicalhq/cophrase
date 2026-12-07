// SPDX-License-Identifier: AGPL-3.0-only

export { createSanitizer, BODY_CLASS, MAX_DEPTH, MAX_INPUT_CHARS } from './sanitizer.ts';
export type {
  CreateSanitizerOptions,
  SanitizeOptions,
  SanitizeResult,
  Sanitizer,
  SanitizeManyOptions,
  UnrenderableReason,
} from './sanitizer.ts';
export {
  backgroundBehind,
  buildFrameDocument,
  checkContrast,
  classifyBody,
  contentSecurityPolicy,
  frameColorScheme,
  parseColor,
  pinColorScheme,
  documentStamp,
  holdsDocument,
} from './frame.ts';
export type {
  BodyAdaptation,
  ContrastFailure,
  ContrastOptions,
  ContrastReport,
  FrameColors,
  FrameLook,
  FrameOptions,
} from './frame.ts';
export type { RewriteKind } from './urls.ts';
export { PLACEHOLDER_IMAGE } from './urls.ts';
export { createOutgoingSanitizer, OUTGOING_MAX_INPUT_CHARS } from './outgoing.ts';
export type {
  CreateOutgoingSanitizerOptions,
  LocalRef,
  OutgoingResult,
  OutgoingSanitizeOptions,
  OutgoingSanitizer,
} from './outgoing.ts';
export { cleanText, escapeHtml, textToHtml } from './text.ts';
export {
  createCalendarSanitizer,
  CALENDAR_ALLOWED_TAGS,
  CALENDAR_MAX_DEPTH,
  CALENDAR_MAX_INPUT_CHARS,
} from './calendar.ts';
export type {
  CalendarSanitizeResult,
  CalendarSanitizer,
  CreateCalendarSanitizerOptions,
} from './calendar.ts';
