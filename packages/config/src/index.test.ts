// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { ConfigError, loadServerConfig } from './index.ts';

function issuesOf(env: Record<string, string>): string[] {
  try {
    loadServerConfig(env);
    return [];
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).issues;
  }
}

describe('loadServerConfig', () => {
  it('applies defaults for local development', () => {
    const config = loadServerConfig({});
    expect(config.NODE_ENV).toBe('development');
    expect(config.DATA_DIR).toBe('.data');
    expect(config.CHANGES_RETENTION_DAYS).toBe(30);
    expect(config.GOOGLE_DESKTOP_CLIENT_ID).toBeUndefined();
  });

  it('treats empty strings as unset', () => {
    expect(
      loadServerConfig({ GOOGLE_DESKTOP_CLIENT_ID: '' }).GOOGLE_DESKTOP_CLIENT_ID,
    ).toBeUndefined();
    expect(loadServerConfig({ AVATAR_UPSTREAM: '' }).AVATAR_UPSTREAM).toBeUndefined();
  });

  it('keeps only its own keys', () => {
    const config = loadServerConfig({ NODE_ENV: 'test', SOMETHING_ELSE: 'x' });
    expect(Object.keys(config)).not.toContain('SOMETHING_ELSE');
  });

  it('rejects invalid values without echoing them', () => {
    try {
      loadServerConfig({ CHANGES_RETENTION_DAYS: 'not-a-number-secret' });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).toContain('CHANGES_RETENTION_DAYS');
      expect(String(error)).not.toContain('not-a-number-secret');
    }
    expect(issuesOf({ NODE_ENV: 'staging' })).toHaveLength(1);
  });
});

describe('public avatar keys', () => {
  it('defaults to resolving here, with no lookup endpoint', () => {
    const config = loadServerConfig({});
    expect(config.AVATAR_UPSTREAM).toBeUndefined();
    expect(config.AVATAR_LOOKUP_ENDPOINT).toBe(false);
    expect(loadServerConfig({ AVATAR_LOOKUP_ENDPOINT: 'true' }).AVATAR_LOOKUP_ENDPOINT).toBe(true);
  });

  it('checks the upstream and its image base', () => {
    expect(issuesOf({ AVATAR_UPSTREAM: 'https://api.example.com/v1' })).toEqual([
      'AVATAR_UPSTREAM: expected an origin (https://host), no path or credentials',
    ]);
    expect(issuesOf({ AVATAR_UPSTREAM_IMAGE_BASE: 'https://img.example.com/' })).toEqual([
      'AVATAR_UPSTREAM_IMAGE_BASE: set only with AVATAR_UPSTREAM',
    ]);
    expect(
      issuesOf({
        AVATAR_UPSTREAM: 'https://api.example.com',
        AVATAR_UPSTREAM_IMAGE_BASE: 'https://img.example.com/x',
      }),
    ).toEqual(['AVATAR_UPSTREAM_IMAGE_BASE: must end with /']);
    expect(issuesOf({ AVATAR_UPSTREAM_IMAGE_BASE: 'http://img.example.com/' })).toHaveLength(1);
    expect(
      issuesOf({
        AVATAR_UPSTREAM: 'https://api.example.com',
        AVATAR_UPSTREAM_IMAGE_BASE: 'https://img.example.com/',
      }),
    ).toEqual([]);
  });
});
