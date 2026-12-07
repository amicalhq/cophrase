// SPDX-License-Identifier: AGPL-3.0-only

// The `data-tray-key` of each tray item, shared by the tray and the panels anchored to it.
import type { Id } from '@cophrase/ids';

export const draftTrayKey = (id: Id<'drf'>) => `draft:${id}`;
export const AI_TRAY_KEY = 'ai';
export const AI_CHAT_TRAY_KEY = 'ai:chat';
