// SPDX-License-Identifier: AGPL-3.0-only

// How skill results that are not plain text show, in the dock and on threads: a `json` answer as
// data (action items get their own list), and an `actions` answer as one line per action with its
// outcome (done, suggested and waiting in Suggestions, not done) and the model's stated reason.
// Everything is plain text: model output is never rendered as HTML.
import { actionOutcomeText, parseActionItems, type SkillActionOutcome } from '@cophrase/client';
import type { Citation } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { Badge, Button } from '@cophrase/ui';
import { aiDock } from '../store.ts';
import { ActionItemList } from './action-items.tsx';

/** A JSON value as indented plain text. */
function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? 'null';
  } catch {
    return String(value);
  }
}

/** A `json` skill's answer: `extract_actions` as action items, anything else as data. */
export function JsonResult({
  data,
  citations,
  threadId,
  skillKey,
}: {
  data: unknown;
  citations: readonly Citation[];
  /** The thread the answer is about (Remind me acts on it); null when unknown. */
  threadId: Id<'thr'> | null;
  /** The skill that answered: only `extract_actions` answers are action items. */
  skillKey: string | null;
}) {
  const items = skillKey === 'extract_actions' ? parseActionItems(data) : null;
  if (items) {
    return <ActionItemList items={items.items} citations={citations} threadId={threadId} />;
  }
  return (
    <pre
      data-testid="ai-json-result"
      className="max-h-80 overflow-auto rounded-md bg-hover p-2 text-xs whitespace-pre-wrap text-fg-secondary"
    >
      {jsonText(data)}
    </pre>
  );
}

/** An `actions` skill's outcomes, one per action. */
export function ActionsResult({ actions }: { actions: readonly SkillActionOutcome[] }) {
  if (actions.length === 0) {
    return (
      <p className="text-sm text-fg-tertiary" data-testid="ai-actions-none">
        AI chose no actions.
      </p>
    );
  }
  const proposed = actions.some((action) => action.outcome === 'proposed');
  return (
    <div className="flex flex-col gap-1.5" data-testid="ai-actions-result">
      <ul className="flex flex-col gap-1.5">
        {actions.map((action) => {
          const text = actionOutcomeText(action);
          return (
            <li
              key={action.index}
              data-testid="ai-action"
              data-outcome={action.outcome}
              className="flex flex-col gap-0.5 rounded-md border border-border px-2.5 py-1.5 text-sm"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-fg">{text.title}</span>
                <Badge
                  variant={
                    action.outcome === 'ran'
                      ? 'secondary'
                      : action.outcome === 'proposed'
                        ? 'outline'
                        : 'destructive'
                  }
                  data-testid="ai-action-outcome"
                >
                  {text.outcome}
                </Badge>
              </div>
              {text.why ? <span className="text-xs text-fg-secondary">{text.why}</span> : null}
              {text.reason ? <span className="text-xs text-fg-tertiary">{text.reason}</span> : null}
            </li>
          );
        })}
      </ul>
      {proposed ? (
        <div>
          <Button
            size="xs"
            variant="outline"
            data-testid="ai-actions-open-suggestions"
            onClick={() => aiDock().open({ tab: 'suggestions' })}
          >
            Review suggestions
          </Button>
        </div>
      ) : null}
    </div>
  );
}
