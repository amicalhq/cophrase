// SPDX-License-Identifier: AGPL-3.0-only

// The local event fan-out, and the workspace header's parsing and errors.
import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { ServerError } from '../src/errors.ts';
import { createEventHub, createLocalEventFanout } from '../src/events.ts';
import { requestedWorkspace, workspaceResolutionError } from '../src/workspace-request.ts';

describe('local event fan-out', () => {
  it("delivers to this process's subscribers, also messages from another process", async () => {
    const fanout = createLocalEventFanout();
    expect(fanout.kind).toBe('local');
    const hub = createEventHub({ fanout });
    const org = newId('org');
    const user = newId('usr');
    const all: unknown[] = [];
    const mine: unknown[] = [];
    hub.subscribe(org, (event) => all.push(event));
    hub.subscribe(org, (event) => mine.push(event), { userId: user });
    hub.publish(org, { type: 'capabilities' }, { userId: user });
    expect(all).toEqual([]);
    expect(mine).toEqual([{ type: 'capabilities' }]);
    // Messages from another process arrive through the fan-out too.
    fanout.publish({ organizationId: org, event: { type: 'changes', seq: '4' } });
    expect(all).toEqual([{ type: 'changes', seq: '4' }]);
    hub.close();
    fanout.publish({ organizationId: org, event: { type: 'capabilities' } });
    expect(all).toHaveLength(1);
    await fanout.close();
  });
});

describe('workspace header', () => {
  it('reads one organization id and refuses anything else', () => {
    const org = newId('org');
    expect(requestedWorkspace({ headers: {} })).toBeUndefined();
    expect(requestedWorkspace({ headers: { 'x-cophrase-workspace': ` ${org} ` } })).toBe(org);
    for (const value of ['', 'usr_01h455vb4pex5vsknk084sn02q', 'nope', [org, org]]) {
      expect(() => requestedWorkspace({ headers: { 'x-cophrase-workspace': value } })).toThrow(
        ServerError,
      );
    }
  });

  it('answers workspace_required and not_a_member as reasons of existing codes', () => {
    const required = workspaceResolutionError('workspace_required');
    expect(required.status).toBe(400);
    expect(required.toJSON()).toMatchObject({
      code: 'bad_request',
      details: { reason: 'workspace_required' },
    });
    const notMember = workspaceResolutionError('not_a_member');
    expect(notMember.status).toBe(403);
    expect(notMember.toJSON()).toMatchObject({
      code: 'forbidden',
      details: { reason: 'not_a_member' },
    });
  });
});
