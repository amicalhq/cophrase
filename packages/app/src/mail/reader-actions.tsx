// SPDX-License-Identifier: AGPL-3.0-only

// The thread toolbar's actions: Reply, Done (or Archive) and Snooze with labels, everything else
// under More. Each runs through the triage dispatcher like its key.
import type { TriageActionId, TriageContext } from '@cophrase/client';
import type { MailView, ShortcutActionId, ThreadSummary } from '@cophrase/contracts';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
  Kbd,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@cophrase/ui';
import {
  IconArchive,
  IconArrowBackUp,
  IconArrowBackUpDouble,
  IconArrowForwardUp,
  IconCalendarPlus,
  IconCircleCheck,
  IconClock,
  IconDots,
  IconFolderSymlink,
  IconMail,
  IconMailOpened,
  IconStar,
  IconStarOff,
  IconTag,
  IconTrash,
} from '@tabler/icons-react';
import type { ReactNode } from 'react';
import { useShortcutHint } from '../keyboard/engine.ts';
import { keyCaps } from './format.ts';
import { triggerTriage } from './triage-ui.tsx';

type ReplyKind = 'reply' | 'reply_all' | 'forward';

function LabelledAction({
  label,
  icon,
  actionId,
  onClick,
  testId,
}: {
  label: string;
  icon: ReactNode;
  actionId: ShortcutActionId;
  onClick: () => void;
  testId: string;
}) {
  const hint = useShortcutHint(actionId);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            data-testid={testId}
            data-action={actionId}
            onClick={onClick}
            className="px-2 text-fg-secondary hover:bg-hover hover:text-fg"
          />
        }
      >
        {icon}
        <span className="hidden @md/reader:inline">{label}</span>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {label}
        {hint ? <Kbd>{keyCaps(hint)}</Kbd> : null}
      </TooltipContent>
    </Tooltip>
  );
}

function MenuAction({
  label,
  icon,
  actionId,
  onClick,
}: {
  label: string;
  icon: ReactNode;
  actionId: ShortcutActionId;
  onClick: () => void;
}) {
  const hint = useShortcutHint(actionId);
  return (
    <DropdownMenuItem data-action={actionId} onClick={onClick}>
      {icon}
      {label}
      {hint ? <DropdownMenuShortcut>{keyCaps(hint)}</DropdownMenuShortcut> : null}
    </DropdownMenuItem>
  );
}

export interface ReaderActionsProps {
  thread: ThreadSummary;
  context: () => TriageContext;
  view: MailView | undefined;
  onReply: (kind: ReplyKind) => void;
  /** Schedule a meeting from the thread, when the calendar is available. */
  onScheduleMeeting?: (() => void) | undefined;
  /**
   * Runs in place of Done's own triage action (an extension's Done for the thread).
   */
  onDone?: (() => void) | undefined;
}

export function ReaderActions({
  thread,
  context,
  view,
  onReply,
  onScheduleMeeting,
  onDone,
}: ReaderActionsProps) {
  const threads = [thread];
  const run = (id: TriageActionId) => triggerTriage(id, threads, context);
  const done =
    onDone !== undefined || view === 'inbox' || view === undefined || view.startsWith('split:');
  const unread = thread.unreadCount > 0;
  return (
    <div data-testid="reader-actions" className="flex items-center gap-0.5">
      <LabelledAction
        label="Reply"
        icon={<IconArrowBackUp stroke={1.75} />}
        actionId="thread.reply"
        testId="reader-reply"
        onClick={() => onReply('reply')}
      />
      <LabelledAction
        label={done ? 'Done' : 'Archive'}
        icon={done ? <IconCircleCheck stroke={1.75} /> : <IconArchive stroke={1.75} />}
        actionId={done ? 'thread.done' : 'thread.archive'}
        testId="reader-done"
        onClick={() => (onDone ? onDone() : run(done ? 'thread.done' : 'thread.archive'))}
      />
      <LabelledAction
        label="Snooze"
        icon={<IconClock stroke={1.75} />}
        actionId="thread.snooze"
        testId="reader-snooze"
        onClick={() => run('thread.snooze')}
      />
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger
            render={
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="More actions"
                    data-testid="reader-more"
                    className="size-7 text-fg-tertiary hover:bg-hover hover:text-fg"
                  />
                }
              />
            }
          >
            <IconDots stroke={1.75} />
          </TooltipTrigger>
          <TooltipContent side="bottom">More actions</TooltipContent>
        </Tooltip>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuGroup>
            <MenuAction
              label="Reply all"
              icon={<IconArrowBackUpDouble stroke={1.75} />}
              actionId="thread.reply_all"
              onClick={() => onReply('reply_all')}
            />
            <MenuAction
              label="Forward"
              icon={<IconArrowForwardUp stroke={1.75} />}
              actionId="thread.forward"
              onClick={() => onReply('forward')}
            />
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <MenuAction
              label={unread ? 'Mark as read' : 'Mark as unread'}
              icon={unread ? <IconMailOpened stroke={1.75} /> : <IconMail stroke={1.75} />}
              actionId="thread.read_toggle"
              onClick={() => run('thread.read_toggle')}
            />
            <MenuAction
              label={thread.starred ? 'Unstar' : 'Star'}
              icon={thread.starred ? <IconStarOff stroke={1.75} /> : <IconStar stroke={1.75} />}
              actionId="thread.star"
              onClick={() => run('thread.star')}
            />
            <MenuAction
              label="Move to…"
              icon={<IconFolderSymlink stroke={1.75} />}
              actionId="thread.move"
              onClick={() => run('thread.move')}
            />
            <MenuAction
              label="Label…"
              icon={<IconTag stroke={1.75} />}
              actionId="thread.label"
              onClick={() => run('thread.label')}
            />
            {onScheduleMeeting ? (
              <DropdownMenuItem data-testid="schedule-meeting" onClick={onScheduleMeeting}>
                <IconCalendarPlus stroke={1.75} />
                Schedule meeting
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <MenuAction
            label={view === 'trash' ? 'Restore from Trash' : 'Move to Trash'}
            icon={<IconTrash stroke={1.75} />}
            actionId="thread.trash"
            onClick={() => run('thread.trash')}
          />
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
