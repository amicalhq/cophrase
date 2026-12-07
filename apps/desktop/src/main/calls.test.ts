// SPDX-License-Identifier: AGPL-3.0-only

// The generic call channel: only the app's own page may call, only names the options added answer,
// and a call gets its payload and the window it came from.
import type { BrowserWindow, WebContents } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { callDispatcher, type CallEvent, type DesktopCall } from './calls.ts';

const sender = { id: 1 } as unknown as WebContents;
const window = { id: 7 } as unknown as BrowserWindow;
const event: CallEvent = { sender, senderFrame: null };

function dispatcher(calls: Record<string, DesktopCall>, allowed = true) {
  return callDispatcher({ calls, allowed: () => allowed, windowOf: () => window });
}

describe('callDispatcher', () => {
  it('runs the named call with its payload and the sender’s window', async () => {
    const echo = vi.fn<DesktopCall>((payload) => ({ echoed: payload }));
    const answer = await dispatcher({ 'sample.echo': echo })(event, 'sample.echo', { n: 1 });
    expect(answer).toEqual({ echoed: { n: 1 } });
    expect(echo).toHaveBeenCalledWith({ n: 1 }, { sender, window });
  });

  it('refuses a name the options did not add, and names from the object prototype', async () => {
    const handle = dispatcher({ 'sample.echo': () => null });
    await expect(handle(event, 'sample.other', null)).rejects.toThrow('Unknown call');
    await expect(handle(event, 'toString', null)).rejects.toThrow('Unknown call');
    await expect(handle(event, 42, null)).rejects.toThrow('Unknown call');
  });

  it('refuses a sender that is not the app’s page before looking at the name', async () => {
    const echo = vi.fn<DesktopCall>(() => null);
    const handle = dispatcher({ 'sample.echo': echo }, false);
    await expect(handle(event, 'sample.echo', null)).rejects.toThrow('Not allowed');
    await expect(handle(event, 'sample.other', null)).rejects.toThrow('Not allowed');
    expect(echo).not.toHaveBeenCalled();
  });
});
