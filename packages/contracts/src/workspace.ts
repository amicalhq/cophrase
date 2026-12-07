// SPDX-License-Identifier: Apache-2.0

// The workspace: the caller's role, the current workspace's read and organization settings.
// The product says "workspace"; contracts and the API say `organization`.
import { idSchema } from '@cophrase/ids';
import { z } from 'zod';
import { AI_INSTRUCTION_MAX_LENGTH } from './ai.ts';

// ---------------------------------------------------------------------------------------------
// Roles

/** A person's role in a workspace (`members.role`). */
export const WORKSPACE_ROLES = ['owner', 'admin', 'member'] as const;
export const WorkspaceRole = z.enum(WORKSPACE_ROLES);
export type WorkspaceRole = z.infer<typeof WorkspaceRole>;

const ROLE_RANK: Record<WorkspaceRole, number> = { member: 0, admin: 1, owner: 2 };

/** True when `role` is `min` or above (`owner` > `admin` > `member`). */
export function roleAtLeast(role: WorkspaceRole, min: WorkspaceRole): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[min];
}

/**
 * A workspace's icon: a small square image as a `data:` URL (PNG, JPEG or WebP, base64), shown
 * beside its name. Clients scale a picked image down before sending it.
 */
export const WORKSPACE_LOGO_MAX_LENGTH = 96_000;
export const WorkspaceLogo = z
  .string()
  .max(WORKSPACE_LOGO_MAX_LENGTH)
  .regex(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/, 'Not an image');

/**
 * A workspace's icon as reads report it: checked as strictly as a write, so only an image data
 * URL ever reaches an `<img>`. Anything else reads as none (the initial shows) rather than
 * failing the whole response.
 */
export const WorkspaceLogoRead = WorkspaceLogo.nullable().optional().catch(null);

// ---------------------------------------------------------------------------------------------
// Reads

/** `GET /v1/workspace`: the caller's workspace and role. */
export const WorkspaceResponse = z.object({
  organization: z.object({
    id: idSchema('org'),
    name: z.string(),
    slug: z.string(),
    /** Its icon as an image data URL (`WorkspaceLogo`); null, left out or not an image: none. */
    logo: WorkspaceLogoRead,
  }),
  role: WorkspaceRole,
  memberCount: z.number().int().nonnegative(),
});
export type WorkspaceResponse = z.infer<typeof WorkspaceResponse>;

// ---------------------------------------------------------------------------------------------
// Organization settings (`organization_settings`, scope `organization`): read through the feed;
// nothing here writes them.

export const ORGANIZATION_SETTINGS_ENTITIES = {
  organizationSetting: 'organization_setting',
} as const;

/**
 * Organization AI instructions: first in the skill prompts of everyone in the workspace. Capped
 * as the user's own instruction is.
 */
export const OrganizationAiInstructionsSetting = z.object({
  text: z.string().trim().max(AI_INSTRUCTION_MAX_LENGTH).nullable().default(null),
});

export const ORGANIZATION_SETTINGS = {
  'ai.instructions': OrganizationAiInstructionsSetting,
} as const;
export type OrganizationSettingKey = keyof typeof ORGANIZATION_SETTINGS;
export type OrganizationSettingValue<K extends OrganizationSettingKey> = z.infer<
  (typeof ORGANIZATION_SETTINGS)[K]
>;
export const OrganizationSettingKey = z.enum(
  Object.keys(ORGANIZATION_SETTINGS) as [OrganizationSettingKey, ...OrganizationSettingKey[]],
);

/** Everyone in the workspace reads; this role and above write. */
export const ORGANIZATION_SETTING_WRITE_ROLE: WorkspaceRole = 'admin';

export function defaultOrganizationSetting<K extends OrganizationSettingKey>(
  key: K,
): OrganizationSettingValue<K> {
  return ORGANIZATION_SETTINGS[key].parse({});
}

/** The `organization_setting` entity; its entity id is the key. */
export const OrganizationSetting = z.object({
  key: OrganizationSettingKey,
  organizationId: idSchema('org'),
  value: z.unknown(),
  revision: z.number().int().nonnegative(),
});
export type OrganizationSetting = z.infer<typeof OrganizationSetting>;
