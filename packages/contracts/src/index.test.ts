// SPDX-License-Identifier: Apache-2.0

import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { CommandRequest, CommandResponse, ServerEvent } from './index.ts';

describe('contracts', () => {
  it('accepts a well-formed command', () => {
    const parsed = CommandRequest.parse({
      id: newId('cmd'),
      type: 'demo_note.create',
      payload: {},
    });
    expect(parsed.type).toBe('demo_note.create');
  });

  it('rejects command types that are not dotted', () => {
    expect(
      CommandRequest.safeParse({ id: newId('cmd'), type: 'Create', payload: {} }).success,
    ).toBe(false);
  });

  it('parses responses and events', () => {
    expect(CommandResponse.parse({ id: newId('cmd'), status: 'applied', seq: '42' }).status).toBe(
      'applied',
    );
    expect(ServerEvent.parse({ type: 'changes', seq: '7' }).type).toBe('changes');
  });
});
