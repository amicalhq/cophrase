// SPDX-License-Identifier: AGPL-3.0-only

// The approval policy for model-chosen tool calls. Steps a user configured (automation steps) never
// come here: this decides only what a model picked.
//
// In order, the first rule that applies wins:
//
// 1. `send` always asks (a floor no setting, skill override or "always allow" lowers; an
//    override's `toolApprovals` may name any key, so the floor is enforced here, not by schema).
// 1b. In an automation in `suggest` mode every call but a `read` asks (`suggest_mode`): suggest
//    executes nothing, whatever the user's policy or "always allow" say.
// 2. A call touching more than 5 threads asks (`bulk`), whatever the effect's policy.
// 3. Once the run has read untrusted content (mail, events, earlier model turns):
//    - an `external` call asks (`untrusted_external`);
//    - a `write` call asks (`untrusted_other_thread`) unless every thread it touches is the
//      thread the run was invoked on. A run invoked on no thread (a thread-less chat), a write on
//      no thread (a calendar event) and a call whose threads cannot be told all count as
//      "another thread";
//    - an `additive` call on threads (a draft, a reminder, a picked skill's draft) asks the same
//      way unless it touches only the invoked thread; an additive call on no thread does not.
// 4. A custom skill (any non-built-in: written, duplicated or imported): a `write` or `external`
//    call runs only when that skill's own "always allow" lists the tool, else asks (`policy`); the
//    user's global `auto` for those effects does not apply to it. Imported skills never carry
//    approvals from their file, so their `write` and `external` calls ask until the user adds one.
// 5. The user's policy for the effect (`read`/`additive` auto, `write`/`external` ask by default).
// 6. The invoked skill's "always allow" for this tool. Only the skill the user invoked counts: a
//    skill the model picks never widens the policy.
// 7. Otherwise ask (`policy`).
import type {
  ApprovalPolicy,
  ApprovalPreview,
  ApprovalReason,
  ToolEffect,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { AgentPendingCall, AgentToolCall } from '../runtime/runtime.ts';
import { threadsOfCall, type RegisteredTool, type ToolRegistry } from '../tools/registry.ts';

/** A write touching more than this many threads always asks. */
export const BULK_THREAD_LIMIT = 5;

export interface PolicyContext {
  /** The user's policy per effect (`user_settings.ai.approvalPolicy`). */
  policy: ApprovalPolicy;
  /** The invoked skill's per-tool "always allow" (its override's `toolApprovals`). */
  toolApprovals: Readonly<Record<string, 'always'>>;
  /** The thread the run was invoked on; null for a run on no thread (a thread-less chat). */
  invokedThreadId: Id<'thr'> | null;
  /** The invoked skill: a built-in, or a custom one (rule 4). */
  skillTrust: 'builtin' | 'custom';
  /** A skill run of an automation in `suggest` mode (rule 1b). */
  suggestOnly?: boolean;
}

export interface CallVerdict {
  action: 'run' | 'ask';
  effect: ToolEffect;
  /** Why it asks (`policy` when it runs). */
  reason: ApprovalReason;
}

/** How one model-chosen call is decided (see the rules above). */
export function evaluateCall(
  tool: Pick<RegisteredTool, 'key' | 'effect' | 'threadOf'> | undefined,
  input: unknown,
  state: { readUntrusted: boolean },
  ctx: PolicyContext,
): CallVerdict {
  // An unknown tool never reaches the model; if one did, treat it as leaving mail and calendar.
  if (!tool) return { action: 'ask', effect: 'external', reason: 'policy' };
  const effect = tool.effect;
  const ask = (reason: ApprovalReason): CallVerdict => ({ action: 'ask', effect, reason });
  if (effect === 'send') return ask('send');
  if (ctx.suggestOnly && effect !== 'read') return ask('suggest_mode');
  const threads = threadsOfCall(tool, input);
  if (effect !== 'read' && (threads === null || threads.length > BULK_THREAD_LIMIT)) {
    return ask('bulk');
  }
  if (state.readUntrusted) {
    if (effect === 'external') return ask('untrusted_external');
    const invoked = ctx.invokedThreadId;
    const onInvokedThreadOnly =
      invoked !== null &&
      threads !== null &&
      threads.length > 0 &&
      threads.every((thread) => thread === invoked);
    if (effect === 'write' && !onInvokedThreadOnly) return ask('untrusted_other_thread');
    if (effect === 'additive' && threads !== null && threads.length > 0 && !onInvokedThreadOnly) {
      return ask('untrusted_other_thread');
    }
  }
  const allowedInSkill =
    Object.hasOwn(ctx.toolApprovals, tool.key) && ctx.toolApprovals[tool.key] === 'always';
  if (ctx.skillTrust !== 'builtin' && (effect === 'write' || effect === 'external')) {
    return allowedInSkill ? { action: 'run', effect, reason: 'policy' } : ask('policy');
  }
  // `send` returned above; the settings schema also pins it to `ask`.
  const mode = (ctx.policy as Record<ToolEffect, string>)[effect];
  if (mode === 'auto') return { action: 'run', effect, reason: 'policy' };
  if (allowedInSkill) return { action: 'run', effect, reason: 'policy' };
  return ask('policy');
}

/**
 * What an asked call acts on beyond its input (a draft's content), read when it asks, and a
 * stricter reason when that content warrants one. Null when there is nothing to show.
 */
export type ApprovalDetails = (
  call: AgentToolCall,
  verdict: CallVerdict,
  state: { readUntrusted: boolean },
) => Promise<
  | { preview: ApprovalPreview; reason?: ApprovalReason }
  /**
   * Nothing to ask: the tool refuses this call whatever the user says (a draft only the user
   * can send), so it runs at once to report that, and no approval is created. The tool must
   * refuse on its own, without an approval, for this to be safe.
   */
  | { toolRefuses: true }
  | null
>;

export interface DescribedCall {
  effect: ToolEffect;
  reason: ApprovalReason;
  preview?: ApprovalPreview;
  toolCallId: string;
}

export interface Decider {
  /** `AgentPolicy.decide`: run or ask, remembering why for `describeCall`. */
  decide(call: AgentToolCall, state: { readUntrusted: boolean }): Promise<'run' | 'ask'>;
  /** The effect, reason and preview of an asked call, as the dock shows them. */
  describeCall(call: AgentPendingCall): DescribedCall;
}

type Remembered = CallVerdict & { preview?: ApprovalPreview };

/**
 * The runtime's `decide` for one agent run over `registry`. The verdict of each call is kept by
 * tool call id, so the reason stored with an approval is the one that made it ask (the run's
 * trust may change later in the same run), with the preview read at that moment.
 */
export function createDecider(
  registry: ToolRegistry,
  ctx: PolicyContext,
  details?: ApprovalDetails,
): Decider {
  const verdicts = new Map<string, Remembered>();
  return {
    async decide(call, state) {
      const verdict: Remembered = evaluateCall(registry.get(call.toolName), call.input, state, ctx);
      if (verdict.action === 'ask' && details) {
        const extra = await details(call, verdict, state);
        if (extra && 'toolRefuses' in extra) {
          verdict.action = 'run';
        } else if (extra) {
          verdict.preview = extra.preview;
          if (extra.reason) verdict.reason = extra.reason;
        }
      }
      verdicts.set(call.toolCallId, verdict);
      return verdict.action;
    },
    describeCall(call) {
      const verdict: Remembered =
        verdicts.get(call.toolCallId) ??
        // Asked without passing through `decide` (a tool's own approval): describe it as asked
        // now, after untrusted content, the strictest reading (no preview: a send without one
        // is refused when it runs).
        evaluateCall(registry.get(call.toolName), call.input, { readUntrusted: true }, ctx);
      return {
        effect: verdict.effect,
        reason: verdict.action === 'ask' ? verdict.reason : 'policy',
        ...(verdict.preview ? { preview: verdict.preview } : {}),
        toolCallId: call.toolCallId,
      };
    },
  };
}
