// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { mcpRedirectKind, shownClientName } from './mcp.ts';

describe('MCP redirect URIs', () => {
  it('allows https websites', () => {
    expect(mcpRedirectKind('https://agent.example.com/callback')).toBe('web');
  });

  it('allows http only on loopback', () => {
    expect(mcpRedirectKind('http://127.0.0.1:8765/callback')).toBe('loopback');
    expect(mcpRedirectKind('http://[::1]:9/cb')).toBe('loopback');
    expect(mcpRedirectKind('http://localhost/cb')).toBe('loopback');
    expect(mcpRedirectKind('http://agent.example.com/cb')).toBeNull();
    expect(mcpRedirectKind('http://127.0.0.1.example.com/cb')).toBeNull();
  });

  it('allows private-use schemes in reverse-DNS form', () => {
    expect(mcpRedirectKind('com.example.agent:/oauth/callback')).toBe('app');
    expect(mcpRedirectKind('io.example.mail-helper://callback')).toBe('app');
  });

  it('refuses schemes that open a browser or carry code', () => {
    for (const uri of [
      'microsoft-edge:https://evil.example/',
      'intent://evil.example/#Intent;scheme=https;end',
      'googlechrome://evil.example/',
      'web+agent://callback',
      'myagent://callback',
      'javascript:alert(1)',
      'data:text/html,hi',
      'file:///etc/passwd',
      'https://user:pass@agent.example.com/cb',
      'https://agent.example.com/cb#fragment',
      'not a url',
    ]) {
      expect(mcpRedirectKind(uri), uri).toBeNull();
    }
  });
});

describe('shownClientName', () => {
  it('cleans and cuts a self-chosen name', () => {
    expect(shownClientName('Mail Helper‮\nby Example')).toBe('Mail Helper by Example');
    expect(Array.from(shownClientName('x'.repeat(300)))).toHaveLength(40);
    expect(shownClientName('')).toBe('Unnamed app');
  });
});
