// SPDX-License-Identifier: AGPL-3.0-only

// AI on the client: the `ai_chat` chat transport for AI SDK's `useChat`, one-off turns (skills
// from a thread or the composer), approvals, proposals, Teach, the synced proposal and AI-state
// collections, the dock's session state, the words the AI surfaces use, skills (collection,
// editor form, import and export), action items, and automation drafts (compiled rules, edits,
// meeting prep), and the AI consent and reports of AI output.
export * from './api.ts';
export * from './chat-transport.ts';
export * from './consent.ts';
export * from './describe.ts';
export * from './dock-state.ts';
export * from './action-items.ts';
export * from './automations.ts';
export * from './skills.ts';
export * from './webhooks.ts';
export * from './settings-collections.ts';
