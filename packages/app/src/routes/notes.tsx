// SPDX-License-Identifier: AGPL-3.0-only

import type { DemoNotesCollection } from '@cophrase/client';
import type { DemoNote } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import {
  AppHeader,
  Button,
  Input,
  ListRow,
  ListRows,
  Notice,
  SkeletonRows,
  toast,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@cophrase/ui';
import { IconNote, IconPencil, IconTrash } from '@tabler/icons-react';
import { useLiveQuery } from '@tanstack/react-db';
import { useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { demoNotesFor, useServer, useSyncStatus } from '../data.ts';
import { OfflineNotice } from '../offline.tsx';
import { userMessage } from '../errors.ts';

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toDateString() === new Date().toDateString()
    ? timeFormat.format(date)
    : dateFormat.format(date);
}

function reportFailure(action: string) {
  return (error: unknown) => {
    toast.error(`Couldn't ${action}`, {
      description: userMessage(error),
    });
  };
}

function ComposeNote({
  collection,
  organizationId,
}: {
  collection: DemoNotesCollection;
  organizationId: string;
}) {
  const [text, setText] = useState('');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = text.trim();
    if (!value) return;
    const now = new Date().toISOString();
    const tx = collection.insert({
      id: newId('dmn'),
      organizationId: organizationId as DemoNote['organizationId'],
      text: value,
      revision: 0,
      createdAt: now,
      updatedAt: now,
    });
    setText('');
    tx.when('settled').catch(reportFailure('save the note'));
  };
  return (
    <form
      onSubmit={submit}
      className="flex items-center gap-2 px-gutter pt-4 pb-3"
      aria-label="New note"
    >
      <Input
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Write a note…"
        aria-label="Note text"
        maxLength={10_000}
        className="h-control flex-1"
      />
      <Button type="submit" disabled={!text.trim()} className="h-control">
        Add note
      </Button>
    </form>
  );
}

function NoteRow({ note, collection }: { note: DemoNote; collection: DemoNotesCollection }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(note.text);
  // Enter, Escape and blur can all end one edit; only the first one counts.
  const finished = useRef(false);

  const startEditing = () => {
    finished.current = false;
    setDraft(note.text);
    setEditing(true);
  };
  const cancel = () => {
    if (finished.current) return;
    finished.current = true;
    setEditing(false);
  };
  const save = () => {
    if (finished.current) return;
    finished.current = true;
    const value = draft.trim();
    setEditing(false);
    if (!value || value === note.text) return;
    collection
      .update(note.id, (d) => {
        d.text = value;
      })
      .when('settled')
      .catch(reportFailure('update the note'));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      save();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancel();
    }
  };
  const remove = () => {
    collection.delete(note.id).when('settled').catch(reportFailure('delete the note'));
  };

  if (editing) {
    return (
      <div
        role="listitem"
        className="flex h-row items-center gap-3 rounded-md bg-selected px-gutter"
      >
        <Input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          onBlur={save}
          aria-label="Edit note"
          className="h-7 flex-1 bg-app"
        />
      </div>
    );
  }

  const firstLine = note.text.split('\n')[0] ?? '';
  return (
    <ListRow
      data-testid="note-row"
      primary="You"
      primaryWidth="auto"
      leading={<IconNote className="size-4 text-fg-faint" stroke={1.75} />}
      subject={firstLine}
      preview={note.revision > 1 ? `Edited · revision ${note.revision}` : undefined}
      time={formatTime(note.updatedAt)}
      timeISO={note.updatedAt}
      openLabel={`Edit note: ${firstLine}`}
      onOpen={startEditing}
      actions={
        <>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Edit"
                  className="text-fg-tertiary hover:bg-hover hover:text-fg"
                  onClick={startEditing}
                />
              }
            >
              <IconPencil stroke={1.75} />
            </TooltipTrigger>
            <TooltipContent side="left">Edit</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Delete"
                  className="text-fg-tertiary hover:bg-hover hover:text-destructive"
                  onClick={remove}
                />
              }
            >
              <IconTrash stroke={1.75} />
            </TooltipTrigger>
            <TooltipContent side="left">Delete</TooltipContent>
          </Tooltip>
        </>
      }
    />
  );
}

function NotesList({
  collection,
  organizationId,
}: {
  collection: DemoNotesCollection;
  organizationId: string;
}) {
  const status = useSyncStatus(collection);
  const { data: notes, isReady } = useLiveQuery({
    query: (q) => q.from({ note: collection }).orderBy(({ note }) => note.createdAt, 'desc'),
  });

  if (!isReady && status?.state === 'offline') {
    return <OfflineNotice />;
  }

  return (
    <>
      <ComposeNote collection={collection} organizationId={organizationId} />
      {!isReady ? (
        <SkeletonRows />
      ) : notes.length === 0 ? (
        <Notice data-testid="notes-empty" className="py-16" title="No notes yet">
          Write one above to see it sync.
        </Notice>
      ) : (
        <ListRows aria-label="Notes" data-testid="notes-list" className="pb-6">
          {notes.map((note) => (
            <NoteRow key={note.id} note={note} collection={collection} />
          ))}
        </ListRows>
      )}
    </>
  );
}

export function NotesPage() {
  const server = useServer();
  const scope = server.state === 'ready' ? server.notesScope : undefined;

  return (
    <div className="flex min-h-full flex-col">
      <AppHeader title="Notes" />
      <div className="flex w-full flex-1 flex-col">
        {server.state === 'ready' ? (
          scope ? (
            <NotesList
              key={`${scope.type}:${scope.id}`}
              collection={demoNotesFor(scope)}
              organizationId={scope.id}
            />
          ) : (
            <Notice data-testid="notes-unavailable" title="Notes aren't available here">
              This server doesn't offer the notes demo.
            </Notice>
          )
        ) : server.state === 'unreachable' ? (
          <OfflineNotice />
        ) : (
          <SkeletonRows />
        )}
      </div>
    </div>
  );
}
