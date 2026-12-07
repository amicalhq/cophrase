// SPDX-License-Identifier: AGPL-3.0-only

// `meeting_prep`: a prep note before an event from the event's detail and recent threads with its
// attendees (the last 30 days, at most 5 threads, within the thread budget). In an event-relative
// automation it reads the invoking event instance and is delivered to Briefs (kind
// `meeting_prep`, briefs/meeting-prep.ts); from chat or the palette it prepares the next meeting.
import type { BuiltInSkill } from '../registry.ts';

export const meetingPrep: BuiltInSkill = {
  key: 'meeting_prep',
  name: 'Meeting prep',
  description: 'Prepare the user for a meeting from the event and recent email with its attendees.',
  prompt:
    'Write a short prep note in markdown for the meeting: what it is for, who attends and what ' +
    'each recently discussed with the user, open questions and pending decisions or commitments, ' +
    'and what the user may want to raise. Say so briefly when no recent email involves the ' +
    'attendees. After each point, cite the messages or event it comes from with their reference ' +
    'tags, for example [m2] or [e1]. Use only headings, lists, emphasis and plain text; no links, ' +
    'images or HTML.',
  config: {
    context: [{ kind: 'event' }, { kind: 'eventThreads', days: 30, limit: 5 }],
    tools: 'none',
    output: 'text',
    surfaces: ['automation', 'chat', 'palette'],
    tier: 'standard',
    toolApprovals: {},
    memories: false,
  },
};
