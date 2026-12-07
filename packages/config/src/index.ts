// SPDX-License-Identifier: AGPL-3.0-only

// The built-in server's configuration: the few keys it reads, from environment variables or a
// host's own values (the desktop app passes a literal). Everything else a host decides is an
// option of the function that uses it (`bootServer`, `createServer`, `linkingFromConfig`, ...).
import { z } from 'zod';

const optionalString = z
  .string()
  .optional()
  .transform((value) => (value === '' ? undefined : value));

const emptyAsUnset = (value: unknown) => (value === '' ? undefined : value);

export const ServerConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  /** Where the embedded database (PGlite) keeps its data, and owned blobs beside it. */
  DATA_DIR: z.string().default('.data'),
  /** Change-log retention in days. */
  CHANGES_RETENTION_DAYS: z.coerce.number().int().min(1).default(30),
  /**
   * Built-in OAuth clients: Google's installed-app client (`google-desktop`, whose secret is not
   * confidential) and the Microsoft public client (`microsoft`). Unset: that client is not offered.
   */
  GOOGLE_DESKTOP_CLIENT_ID: optionalString,
  GOOGLE_DESKTOP_CLIENT_SECRET: optionalString,
  MICROSOFT_DEFAULT_CLIENT_ID: optionalString,
  /**
   * Public avatars (logos, Gravatar): another server's origin whose lookup endpoint answers for
   * this one (`https://api.example.com`). Unset: this server resolves them itself.
   */
  AVATAR_UPSTREAM: z.preprocess(emptyAsUnset, z.url({ protocol: /^https?$/ }).optional()),
  /**
   * Serve the public lookup endpoint (`GET /v1/public/avatars/lookup`) to other servers. Off by
   * default: on a small server it would tell anyone what its users receive mail from. The
   * image route is always served.
   */
  AVATAR_LOOKUP_ENDPOINT: z.preprocess(emptyAsUnset, z.stringbool().default(false)),
  /**
   * Where `AVATAR_UPSTREAM`'s images load from, ending in `/`. Images are downloaded only from
   * `<base><sha256>`, https only. Default: the upstream's own `/v1/public/avatars/i/`.
   */
  AVATAR_UPSTREAM_IMAGE_BASE: z.preprocess(emptyAsUnset, z.url({ protocol: /^https$/ }).optional()),
});

export type ServerConfig = z.infer<typeof ServerConfigSchema>;

export class ConfigError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid configuration:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

/** Checks between keys that the schema can't express. Returns the problems (never values). */
export function serverConfigIssues(
  config: Pick<ServerConfig, 'AVATAR_UPSTREAM' | 'AVATAR_UPSTREAM_IMAGE_BASE'>,
): string[] {
  const issues: string[] = [];
  if (config.AVATAR_UPSTREAM !== undefined) {
    const url = new URL(config.AVATAR_UPSTREAM);
    if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
      issues.push('AVATAR_UPSTREAM: expected an origin (https://host), no path or credentials');
    }
  }
  const imageBase = config.AVATAR_UPSTREAM_IMAGE_BASE;
  if (imageBase !== undefined && !imageBase.endsWith('/')) {
    issues.push('AVATAR_UPSTREAM_IMAGE_BASE: must end with /');
  }
  if (imageBase !== undefined && config.AVATAR_UPSTREAM === undefined) {
    issues.push('AVATAR_UPSTREAM_IMAGE_BASE: set only with AVATAR_UPSTREAM');
  }
  return issues;
}

/** Parses and validates configuration. Never logs values. */
export function loadServerConfig(
  env: Record<string, string | undefined> = process.env,
): ServerConfig {
  const result = ServerConfigSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    );
  }
  const issues = serverConfigIssues(result.data);
  if (issues.length > 0) throw new ConfigError(issues);
  return result.data;
}
