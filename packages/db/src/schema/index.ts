// SPDX-License-Identifier: AGPL-3.0-only

// Core tables in `public`: the identity tables (people, workspaces, memberships) and the
// platform tables. An identity provider may add tables of its own beside them.
export * from './identity.ts';
export * from './platform.ts';
