// SPDX-License-Identifier: AGPL-3.0-only

// Tailwind classes per event palette key (literal strings, so Tailwind sees them). Values come
// from `@cophrase/theme`'s event tokens (light and dark).
import type { EventColorName } from '@cophrase/theme';

export interface EventColorClasses {
  /** Tinted block background and its text. */
  block: string;
  /** Solid mark: the leading stripe, swatches, dots. */
  solid: string;
  /** Outline for unanswered invitations. */
  outline: string;
  /** Text in the event color (agenda times, month chip dots). */
  text: string;
}

export const EVENT_COLOR_CLASSES: Readonly<Record<EventColorName, EventColorClasses>> = {
  red: {
    block: 'bg-event-red-soft text-event-red-text',
    solid: 'bg-event-red',
    outline: 'border-event-red',
    text: 'text-event-red-text',
  },
  orange: {
    block: 'bg-event-orange-soft text-event-orange-text',
    solid: 'bg-event-orange',
    outline: 'border-event-orange',
    text: 'text-event-orange-text',
  },
  amber: {
    block: 'bg-event-amber-soft text-event-amber-text',
    solid: 'bg-event-amber',
    outline: 'border-event-amber',
    text: 'text-event-amber-text',
  },
  yellow: {
    block: 'bg-event-yellow-soft text-event-yellow-text',
    solid: 'bg-event-yellow',
    outline: 'border-event-yellow',
    text: 'text-event-yellow-text',
  },
  lime: {
    block: 'bg-event-lime-soft text-event-lime-text',
    solid: 'bg-event-lime',
    outline: 'border-event-lime',
    text: 'text-event-lime-text',
  },
  green: {
    block: 'bg-event-green-soft text-event-green-text',
    solid: 'bg-event-green',
    outline: 'border-event-green',
    text: 'text-event-green-text',
  },
  teal: {
    block: 'bg-event-teal-soft text-event-teal-text',
    solid: 'bg-event-teal',
    outline: 'border-event-teal',
    text: 'text-event-teal-text',
  },
  cyan: {
    block: 'bg-event-cyan-soft text-event-cyan-text',
    solid: 'bg-event-cyan',
    outline: 'border-event-cyan',
    text: 'text-event-cyan-text',
  },
  blue: {
    block: 'bg-event-blue-soft text-event-blue-text',
    solid: 'bg-event-blue',
    outline: 'border-event-blue',
    text: 'text-event-blue-text',
  },
  indigo: {
    block: 'bg-event-indigo-soft text-event-indigo-text',
    solid: 'bg-event-indigo',
    outline: 'border-event-indigo',
    text: 'text-event-indigo-text',
  },
  violet: {
    block: 'bg-event-violet-soft text-event-violet-text',
    solid: 'bg-event-violet',
    outline: 'border-event-violet',
    text: 'text-event-violet-text',
  },
  pink: {
    block: 'bg-event-pink-soft text-event-pink-text',
    solid: 'bg-event-pink',
    outline: 'border-event-pink',
    text: 'text-event-pink-text',
  },
  gray: {
    block: 'bg-event-gray-soft text-event-gray-text',
    solid: 'bg-event-gray',
    outline: 'border-event-gray',
    text: 'text-event-gray-text',
  },
};

export function eventColor(name: string): EventColorClasses {
  return EVENT_COLOR_CLASSES[name as EventColorName] ?? EVENT_COLOR_CLASSES.blue;
}
