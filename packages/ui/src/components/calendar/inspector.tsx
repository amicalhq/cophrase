// SPDX-License-Identifier: AGPL-3.0-only

// The event inspector: details of the selected event in a panel beside the grid, as property
// rows (a label column and the value beside it): time and recurrence, video call, location,
// calendar and guests with their answers, then the description, RSVP, and edit and delete for
// events the user may change. Values the user may change open the editor when clicked.
import {
  IconCircleCheck,
  IconCircleX,
  IconEdit,
  IconHelpCircle,
  IconRepeat,
  IconTrash,
  IconVideo,
  IconX,
} from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { SenderAvatar } from '../app/sender-avatar.tsx';
import { Button } from '../ui/button.tsx';
import { eventColor } from './colors.ts';

export type InspectorResponse = 'needsAction' | 'accepted' | 'tentative' | 'declined';

export interface InspectorAttendee {
  name: string | null;
  email: string;
  response: InspectorResponse;
  organizer: boolean;
  self: boolean;
  optional: boolean;
}

export interface EventInspectorProps {
  title: string;
  color: string;
  /** "Wednesday, November 4 · 2:00 – 3:00 PM" */
  when: string;
  recurrence?: string | null;
  location?: string | null;
  calendar: string;
  conference?: { label: string; url: string | null; pending: boolean } | null;
  attendees: readonly InspectorAttendee[];
  /** A guest's avatar (a photo when known); the monogram by default. Never a logo. */
  attendeeAvatar?: (attendee: InspectorAttendee) => React.ReactNode;
  /** Sanitized by the server (calendar profile: text, links, basic formatting). */
  descriptionHtml?: string | null;
  selfResponse?: InspectorResponse | null;
  canRespond: boolean;
  canEdit: boolean;
  /** Short notes shown under the title ("Saving…", "Repeats (shown in Google Calendar)"). */
  notices?: readonly string[];
  loading?: boolean;
  onEdit?: () => void;
  onDelete?: () => void;
  onRespond?: (response: Exclude<InspectorResponse, 'needsAction'>) => void;
  onJoin?: () => void;
  onClose: () => void;
  className?: string;
}

const RESPONSE_LABEL: Record<InspectorResponse, string> = {
  accepted: 'Going',
  tentative: 'Maybe',
  declined: 'Declined',
  needsAction: 'Awaiting',
};

const ANSWERS = [
  ['accepted', 'Yes'],
  ['tentative', 'Maybe'],
  ['declined', 'No'],
] as const;

function ResponseIcon({ response }: { response: InspectorResponse }) {
  const className = 'size-3.5 shrink-0';
  if (response === 'accepted')
    return (
      <IconCircleCheck aria-hidden className={cn(className, 'text-accent-text')} stroke={1.75} />
    );
  if (response === 'declined')
    return <IconCircleX aria-hidden className={cn(className, 'text-fg-tertiary')} stroke={1.75} />;
  return <IconHelpCircle aria-hidden className={cn(className, 'text-fg-faint')} stroke={1.75} />;
}

/**
 * One property: the label in tertiary and the value beside it. When the event can be changed,
 * the value is a quiet button that opens the editor.
 */
function Property({
  label,
  children,
  onEdit,
}: {
  label: string;
  children: React.ReactNode;
  onEdit?: (() => void) | undefined;
}) {
  const value = 'min-w-0 flex-1 rounded-md px-2 py-1 text-start text-ui text-fg';
  return (
    <div role="group" aria-label={label} className="flex items-start gap-1">
      <span className="w-20 shrink-0 py-1 text-xs leading-5 text-fg-tertiary">{label}</span>
      {onEdit ? (
        <button
          type="button"
          onClick={onEdit}
          className={cn(
            value,
            'outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-focus',
          )}
        >
          {children}
        </button>
      ) : (
        <div className={value}>{children}</div>
      )}
    </div>
  );
}

export function EventInspector({
  title,
  color,
  when,
  recurrence,
  location,
  calendar,
  conference,
  attendees,
  attendeeAvatar,
  descriptionHtml,
  selfResponse,
  canRespond,
  canEdit,
  notices = [],
  loading = false,
  onEdit,
  onDelete,
  onRespond,
  onJoin,
  onClose,
  className,
}: EventInspectorProps) {
  const swatch = eventColor(color);
  const going = attendees.filter((a) => a.response === 'accepted').length;
  const edit = canEdit && onEdit ? onEdit : undefined;
  return (
    <aside
      aria-label="Event details"
      data-testid="event-inspector"
      className={cn('flex min-h-0 flex-col bg-app', className)}
    >
      <div className="flex h-12 shrink-0 items-center justify-end gap-0.5 px-3">
        {edit ? (
          <Button variant="ghost" size="icon-sm" aria-label="Edit event" onClick={edit}>
            <IconEdit stroke={1.75} />
          </Button>
        ) : null}
        {onDelete ? (
          <Button variant="ghost" size="icon-sm" aria-label="Delete event" onClick={onDelete}>
            <IconTrash stroke={1.75} />
          </Button>
        ) : null}
        <Button variant="ghost" size="icon-sm" aria-label="Close details" onClick={onClose}>
          <IconX stroke={1.75} />
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 pb-5">
        <div className="flex items-start gap-2.5">
          <span aria-hidden className={cn('mt-1.5 h-4 w-1 shrink-0 rounded-full', swatch.solid)} />
          <div className="min-w-0">
            <h2 className="text-lg leading-snug font-semibold text-pretty text-fg">{title}</h2>
            {notices.map((notice) => (
              <p key={notice} className="mt-0.5 text-xs text-fg-tertiary">
                {notice}
              </p>
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-0.5">
          <Property label="When" onEdit={edit}>
            {when.split(' · ').map((part, i) => (
              <span key={part} className={cn('block', i > 0 && 'text-fg-secondary')}>
                {part}
              </span>
            ))}
            {recurrence ? (
              <span className="mt-0.5 flex items-center gap-1 text-xs text-fg-tertiary">
                <IconRepeat aria-hidden className="size-3 shrink-0" stroke={1.75} />
                <span className="min-w-0 truncate">{recurrence}</span>
              </span>
            ) : null}
          </Property>
          {conference ? (
            <Property label="Video call">
              {conference.url && onJoin ? (
                <Button size="sm" onClick={onJoin} className="-ms-1">
                  <IconVideo stroke={1.75} />
                  Join {conference.label}
                </Button>
              ) : (
                <span className="text-fg-secondary">
                  {conference.pending
                    ? `${conference.label} link is being created…`
                    : conference.label}
                </span>
              )}
            </Property>
          ) : null}
          {location ? (
            <Property label="Location" onEdit={edit}>
              <span className="break-words">{location}</span>
            </Property>
          ) : null}
          <Property label="Calendar">
            <span className="flex min-w-0 items-center gap-2">
              <span aria-hidden className={cn('size-2.5 shrink-0 rounded-sm', swatch.solid)} />
              <span className="min-w-0 break-words">{calendar}</span>
            </span>
          </Property>
          {attendees.length > 0 ? (
            <Property label="Guests">
              {attendees.length} {attendees.length === 1 ? 'guest' : 'guests'}
              <span className="text-fg-tertiary"> · {going} going</span>
              <ul className="mt-1.5 flex flex-col gap-1.5">
                {attendees.map((a) => (
                  <li key={a.email} className="flex min-w-0 items-center gap-2 text-xs">
                    <ResponseIcon response={a.response} />
                    {attendeeAvatar ? (
                      attendeeAvatar(a)
                    ) : (
                      <SenderAvatar email={a.email} name={a.name} size={16} />
                    )}
                    <span
                      className={cn(
                        'min-w-0 truncate text-fg-secondary',
                        a.response === 'declined' && 'text-fg-tertiary',
                      )}
                    >
                      {a.name || a.email}
                      {a.self ? ' (you)' : ''}
                    </span>
                    <span className="ms-auto shrink-0 text-fg-tertiary">
                      {a.organizer
                        ? 'Organizer'
                        : a.optional
                          ? 'Optional'
                          : RESPONSE_LABEL[a.response]}
                    </span>
                  </li>
                ))}
              </ul>
            </Property>
          ) : null}
        </div>
        {loading ? <p className="text-xs text-fg-tertiary">Loading details…</p> : null}
        {descriptionHtml ? (
          <div className="flex flex-col gap-1.5">
            <span className="text-xs text-fg-tertiary">Description</span>
            <div
              data-testid="event-description"
              className="calendar-description text-ui break-words text-fg-secondary"
              // Sanitized server-side with the calendar profile (no images, scripts or remote resources).
              dangerouslySetInnerHTML={{ __html: descriptionHtml }}
            />
          </div>
        ) : null}
      </div>
      {canRespond && onRespond ? (
        <div
          className="flex items-center gap-2 border-t border-border px-4 py-2.5"
          role="group"
          aria-label="Your answer"
        >
          <span className="me-auto text-ui text-fg-secondary">Going?</span>
          <div className="flex items-center gap-0.5 rounded-md bg-hover p-0.5">
            {ANSWERS.map(([response, label]) => {
              const pressed = selfResponse === response;
              return (
                <button
                  key={response}
                  type="button"
                  aria-pressed={pressed}
                  onClick={() => onRespond(response)}
                  className={cn(
                    'h-6 min-w-12 rounded-sm px-2.5 text-ui font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-focus',
                    pressed
                      ? 'bg-panel text-fg shadow-xs dark:bg-selected'
                      : 'text-fg-secondary hover:text-fg',
                  )}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </aside>
  );
}
