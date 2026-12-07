// SPDX-License-Identifier: AGPL-3.0-only

// Gmail REST API wire shapes (the subset the adapter reads and the fake serves).

export interface GmailHeader {
  name: string;
  value: string;
}

export interface GmailMessagePart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: { attachmentId?: string; size?: number; data?: string };
  parts?: GmailMessagePart[];
}

export interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  historyId?: string;
  internalDate?: string;
  sizeEstimate?: number;
  payload?: GmailMessagePart;
  /** base64url, only with `format=raw`. */
  raw?: string;
}

export interface GmailMessageRef {
  id: string;
  threadId: string;
  labelIds?: string[];
}

export interface GmailLabel {
  id: string;
  name: string;
  type?: 'system' | 'user';
  messageListVisibility?: 'show' | 'hide';
  labelListVisibility?: 'labelShow' | 'labelShowIfUnread' | 'labelHide';
  color?: { textColor?: string; backgroundColor?: string };
  messagesTotal?: number;
  messagesUnread?: number;
  threadsTotal?: number;
  threadsUnread?: number;
}

export interface GmailProfile {
  emailAddress: string;
  messagesTotal?: number;
  threadsTotal?: number;
  historyId: string;
}

export interface GmailListMessagesResponse {
  messages?: GmailMessageRef[];
  nextPageToken?: string;
  resultSizeEstimate?: number;
}

export interface GmailHistoryRecord {
  id: string;
  messages?: GmailMessageRef[];
  messagesAdded?: Array<{ message: GmailMessageRef }>;
  messagesDeleted?: Array<{ message: GmailMessageRef }>;
  labelsAdded?: Array<{ message: GmailMessageRef; labelIds: string[] }>;
  labelsRemoved?: Array<{ message: GmailMessageRef; labelIds: string[] }>;
}

export interface GmailHistoryResponse {
  history?: GmailHistoryRecord[];
  nextPageToken?: string;
  historyId: string;
}

export interface GmailAttachmentResponse {
  attachmentId?: string;
  size: number;
  data: string;
}

export interface GmailErrorBody {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    errors?: Array<{ reason?: string; domain?: string; message?: string }>;
    /** google.rpc details; an `ErrorInfo` names the quota limit a refusal hit. */
    details?: Array<{ '@type'?: string; reason?: string; metadata?: Record<string, unknown> }>;
  };
}

export const HISTORY_TYPES = ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved'];

export interface GmailDraft {
  id: string;
  message?: GmailMessageRef;
}

export interface GmailListDraftsResponse {
  drafts?: GmailDraft[];
  nextPageToken?: string;
  resultSizeEstimate?: number;
}

export interface GmailSendAs {
  sendAsEmail: string;
  displayName?: string;
  replyToAddress?: string;
  signature?: string;
  isPrimary?: boolean;
  isDefault?: boolean;
  /** Only on non-primary addresses: `accepted` once the owner confirmed it. */
  verificationStatus?: 'accepted' | 'pending' | 'verificationStatusUnspecified';
}
