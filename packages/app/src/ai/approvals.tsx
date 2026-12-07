// SPDX-License-Identifier: AGPL-3.0-only

// Approval cards: a call a run waits on, exactly as it would run (for a send: recipients,
// subject, the whole text, new recipients highlighted). Approve, deny, or "always allow in this
// skill" (never for a send). A decision that leaves no call open resumes the run in the
// background; its continuation streams into the dock.
import {
  approvalReasonText,
  callInputText,
  canAlwaysAllow,
  decideApproval,
  decisionKey,
  EFFECT_LABELS,
  toolTitle,
} from '@cophrase/client';
import type { ApprovalRequest } from '@cophrase/contracts';
import { AiApprovalCard, toast, type AiApprovalState } from '@cophrase/ui';
import { apiFor } from '../workspace/set.ts';
import { openDraft } from '../compose/store.ts';
import { fileSize } from '../mail/format.ts';
import { resumeIfIdle } from './dock-chat.ts';
import {
  aiChat,
  aiChatTransport,
  aiDock,
  refreshApprovals,
  useAiDock,
  type WorkspaceApproval,
} from './store.ts';

async function decide(approval: WorkspaceApproval, approve: boolean, alwaysInSkill = false) {
  const dock = aiDock();
  dock.setDecision(approval.runId, approval.callId, 'deciding');
  try {
    // In the workspace whose run waits on it (several workspaces).
    const outcome = await decideApproval(apiFor(approval.organizationId), {
      runId: approval.runId,
      callId: approval.callId,
      approve,
      ...(alwaysInSkill ? { alwaysInSkill: true } : {}),
    });
    if (!outcome.ok) {
      dock.setDecision(approval.runId, approval.callId, 'failed');
      toast.error(
        outcome.error.code === 'conflict'
          ? 'This request expired or was already answered'
          : 'Couldn’t save your answer',
        { id: `ai-decide-${approval.callId}` },
      );
      refreshApprovals();
      return;
    }
    dock.setDecision(approval.runId, approval.callId, approve ? 'approved' : 'denied');
    refreshApprovals();
    if (outcome.result.resumed) {
      // The run continues in the background; stream its answer into the dock.
      // While a turn streams, the chat picks it up when that turn finishes.
      aiChatTransport().expectResume(approval.runId);
      resumeIfIdle(aiChat(), aiChatTransport());
    }
  } catch {
    dock.setDecision(approval.runId, approval.callId, 'failed');
    toast.error('Couldn’t save your answer', { id: `ai-decide-${approval.callId}` });
  }
}

function expiresLabel(expiresAt: string): string | undefined {
  const minutes = Math.round((Date.parse(expiresAt) - Date.now()) / 60_000);
  if (Number.isNaN(minutes)) return undefined;
  if (minutes <= 0) return 'Expired';
  if (minutes < 60) return `Expires in ${minutes} min`;
  return `Expires in ${Math.round(minutes / 60)} h`;
}

/** One waiting call as a card (in the chat and in the Approvals tab). */
export function ApprovalItem({ approval }: { approval: ApprovalRequest }) {
  const key = decisionKey(approval.runId, approval.callId);
  const decided = useAiDock((dock) => dock.decisions[key]);
  const expired = Date.parse(approval.expiresAt) <= Date.now();
  const state: AiApprovalState = decided ?? (expired ? 'expired' : 'pending');
  const preview = approval.preview;
  const send = preview
    ? {
        from: preview.from,
        to: preview.to,
        cc: preview.cc,
        bcc: preview.bcc,
        subject: preview.subject,
        body: preview.body,
        bodyTruncated: preview.bodyTruncated,
        attachments: preview.attachments.map((a) => ({
          filename: a.filename,
          size: fileSize(a.size),
        })),
        newRecipients: preview.newRecipients,
        needsManualSend: preview.needsManualSend,
      }
    : undefined;
  return (
    <AiApprovalCard
      data-testid="ai-approval"
      data-tool={approval.toolKey}
      title={toolTitle(approval.toolKey)}
      effect={EFFECT_LABELS[approval.effect]}
      reason={approvalReasonText(approval.reason)}
      inputText={preview ? undefined : callInputText(approval.input)}
      send={send}
      state={state}
      expiresLabel={expiresLabel(approval.expiresAt)}
      onApprove={() => void decide(approval, true)}
      onDeny={() => void decide(approval, false)}
      onAlwaysAllow={canAlwaysAllow(approval) ? () => void decide(approval, true, true) : undefined}
      onOpenDraft={preview ? () => void openDraft(preview.draftId) : undefined}
    />
  );
}
