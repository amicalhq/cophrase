// SPDX-License-Identifier: AGPL-3.0-only

export const AI_MODULE_ID = 'ai';
export const AI_SCHEMA = 'ai';
/** The per-mailbox drain of domain events (keyed by `mailboxId`). */
export const AI_PIPELINE_JOB = 'ai.pipeline';
/** The per-organization scheduler of automations (keyed by `organizationId`). */
export const AI_SCHEDULER_JOB = 'ai.scheduler';
/** Recreates lost pipeline, scheduler and backfill jobs (every 5 minutes). */
export const AI_HEAL_JOB = 'ai.heal';
/** One webhook delivery attempt (one row per attempt). */
export const AI_WEBHOOK_JOB = 'ai.webhook';
