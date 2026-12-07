// SPDX-License-Identifier: AGPL-3.0-only

// Mirroring app labels to Gmail as `AI/<label name>` (see job.ts and toggle.ts).
export { CREATE_STARTED, MIRROR_BATCH, createLabelMirrorJob } from './job.ts';
export type { LabelMirrorJobDeps } from './job.ts';
export { LABEL_MIRROR_ACTOR, LABEL_MIRROR_JOB } from './kinds.ts';
export { MIRROR_PARENT, loadMirrorSummaries, loadMirrorTargets, mirrorLabelName } from './state.ts';
export type { MirrorTarget } from './state.ts';
export { applyMirrorChange, mirrorMailboxes } from './toggle.ts';
