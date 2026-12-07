// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { buildRawMessage, parseMime, rootThreadKey } from './mime.ts';

describe('mime', () => {
  it('round-trips a built message with an attachment and threading headers', async () => {
    const raw = buildRawMessage({
      from: { name: 'Alice', email: 'alice@example.test' },
      to: [{ email: 'bob@example.test' }],
      subject: 'Re: Plans',
      date: new Date(Date.UTC(2026, 0, 2)),
      text: 'plain',
      html: '<p>rich</p>',
      messageId: '<b@x>',
      inReplyTo: '<a@x>',
      references: ['<a@x>'],
      attachments: [
        { filename: 'n.txt', mimeType: 'text/plain', content: new TextEncoder().encode('hi') },
      ],
    });
    const parsed = await parseMime(raw);
    expect(parsed.subject).toBe('Re: Plans');
    expect(parsed.from).toEqual({ name: 'Alice', email: 'alice@example.test' });
    expect(parsed.body.html).toContain('rich');
    expect(parsed.body.text).toContain('plain');
    expect(parsed.attachments[0]).toMatchObject({ filename: 'n.txt', size: 2, inline: false });
    expect(rootThreadKey(parsed)).toBe('<a@x>');
  });
});
