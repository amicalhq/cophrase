// SPDX-License-Identifier: AGPL-3.0-only

// Our own From check over raw messages signed in the test with real keys; DNS is a table.
import { createHash, generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DkimTemporaryError,
  canonicalBody,
  dkimAligned,
  ownDkimAuthenticatesFrom,
  singleFromAddress,
  splitMessage,
} from './own-dkim.ts';
import { signedData } from './unsubscribe/dkim.ts';

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const attacker = generateKeyPairSync('rsa', { modulusLength: 2048 });
const spki = (key: KeyObject) => key.export({ format: 'der', type: 'spki' }).toString('base64');
const DNS: Record<string, string[]> = {
  's1._domainkey.example.com': [`v=DKIM1; k=rsa; p=${spki(rsa.publicKey)}`],
  's1._domainkey.mail.example.com': [`v=DKIM1; k=rsa; p=${spki(rsa.publicKey)}`],
  's1._domainkey.example.net': [`v=DKIM1; k=rsa; p=${spki(attacker.publicKey)}`],
};
const lookups: string[] = [];
const resolve = (name: string) => {
  lookups.push(name);
  const records = DNS[name];
  return records ? Promise.resolve(records) : Promise.reject(new Error('ENOTFOUND'));
};
const NOW = new Date('2026-12-02T08:00:00Z');
const FROM = 'ana@example.com';

const ICS = [
  'BEGIN:VCALENDAR',
  'METHOD:REQUEST',
  'BEGIN:VEVENT',
  'UID:abc@example.com',
  'ORGANIZER:mailto:ana@example.com',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

interface Build {
  from?: string;
  extraFrom?: string;
  d?: string;
  key?: KeyObject;
  h?: string;
  c?: string;
  /** Extra tags (e.g. `l=10;`). */
  tags?: string;
  body?: string;
  /** Headers above the signature, as a sender could add them. */
  above?: string[];
  /** Headers below the signed ones, unsigned. */
  below?: string[];
}

/** A raw message with one DKIM-Signature made over it (relaxed headers). */
function build(options: Build = {}): string {
  const body = options.body ?? `Hello\r\n\r\n${ICS}\r\n`;
  const c = options.c ?? 'relaxed/relaxed';
  const bodyCanon = c.split('/')[1] as 'simple' | 'relaxed';
  const bh = createHash('sha256').update(canonicalBody(body, bodyCanon), 'latin1').digest('base64');
  const headers = [
    { name: 'From', value: ` ${options.from ?? `Ana <${FROM}>`}` },
    ...(options.extraFrom ? [{ name: 'From', value: ` ${options.extraFrom}` }] : []),
    { name: 'To', value: ' sam@icloud.example' },
    { name: 'Subject', value: ' Invitation: Planning' },
    { name: 'Date', value: ' Wed, 02 Dec 2026 07:00:00 +0000' },
    { name: 'MIME-Version', value: ' 1.0' },
    { name: 'Content-Type', value: ' text/calendar; method=REQUEST' },
  ];
  const h = options.h ?? 'from:to:subject:date:mime-version:content-type';
  const unsigned = {
    name: 'DKIM-Signature',
    value: ` v=1; a=rsa-sha256; c=${c}; d=${options.d ?? 'example.com'}; s=s1; ${options.tags ?? ''}h=${h}; bh=${bh}; b=`,
  };
  const data = signedData(headers, unsigned, h.split(':'));
  const b = cryptoSign('sha256', Buffer.from(data), options.key ?? rsa.privateKey).toString(
    'base64',
  );
  const lines = [
    ...(options.above ?? []),
    `DKIM-Signature:${unsigned.value}${b}`,
    ...headers.map((header) => `${header.name}:${header.value}`),
    ...(options.below ?? []),
  ];
  return `${lines.join('\r\n')}\r\n\r\n${body}`;
}

const check = (raw: string | Uint8Array, from: string | null = FROM) =>
  ownDkimAuthenticatesFrom(raw, from, { resolve, now: NOW });

describe('own DKIM + DMARC alignment check', () => {
  it('authenticates a From signed by its own domain, from bytes or text', async () => {
    const raw = build();
    expect(await check(raw)).toBe(true);
    expect(await check(Buffer.from(raw, 'latin1'))).toBe(true);
  });

  it('accepts a signature from the same organizational domain (relaxed alignment)', async () => {
    expect(await check(build({ d: 'mail.example.com' }))).toBe(true);
    expect(await check(build({ from: 'Ana <ana@mail.example.com>' }), 'ana@mail.example.com')).toBe(
      true,
    );
  });

  it('refuses a signature by an unaligned domain without looking up its key', async () => {
    lookups.length = 0;
    expect(await check(build({ d: 'example.net', key: attacker.privateKey }))).toBe(false);
    expect(lookups).toEqual([]);
  });

  it('refuses a signature made with a key the domain did not publish', async () => {
    expect(await check(build({ key: attacker.privateKey }))).toBe(false);
  });

  it('refuses a body swapped under a validly signed header block', async () => {
    const raw = build();
    const swapped = raw.replace(
      'ORGANIZER:mailto:ana@example.com',
      'ORGANIZER:mailto:eve@attacker.example',
    );
    expect(swapped).not.toBe(raw);
    expect(await check(swapped)).toBe(false);
    expect(await check(`${raw}BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n`)).toBe(false);
  });

  it('refuses a body length limit, which lets anyone append content', async () => {
    const body = `Hello\r\n`;
    expect(await check(build({ body, tags: `l=${body.length}; ` }))).toBe(false);
  });

  it('refuses a From the signature does not cover or that differs from the stored one', async () => {
    expect(await check(build({ h: 'to:subject:date:mime-version:content-type' }))).toBe(false);
    expect(await check(build(), 'bob@example.com')).toBe(false);
    expect(await check(build(), null)).toBe(false);
  });

  it('refuses a signature that leaves the MIME structure unsigned', async () => {
    expect(await check(build({ h: 'from:to:subject:date:mime-version' }))).toBe(false);
    expect(await check(build({ h: 'from:to:subject:date:content-type' }))).toBe(false);
    // A second, unsigned Content-Type a reader might pick instead of the signed one.
    const extra = 'Content-Type: multipart/mixed; boundary=x';
    expect(await check(build({ above: [extra] }))).toBe(false);
    expect(await check(build({ below: [extra] }))).toBe(false);
    // Oversigned (listed twice): an added instance would break the signature, so it passes.
    expect(
      await check(build({ h: 'from:to:subject:date:mime-version:content-type:content-type' })),
    ).toBe(true);
  });

  it('refuses two From headers or a From with two addresses', async () => {
    expect(await check(build({ extraFrom: 'eve@example.net' }))).toBe(false);
    expect(await check(build({ from: `${FROM}, eve@example.net` }))).toBe(false);
  });

  it('ignores Authentication-Results a sender put in the message', async () => {
    const forged = [
      'Authentication-Results: mx.example.org; dmarc=pass header.from=example.com',
      'Authentication-Results: dmarc.icloud.com; dmarc=pass header.from=example.com',
    ];
    expect(await check(build({ key: attacker.privateKey, above: forged }))).toBe(false);
  });

  it('throws on a failed key lookup (retry later), but not on a missing key', async () => {
    const timeout = () => Promise.reject(Object.assign(new Error('t'), { code: 'ETIMEOUT' }));
    await expect(
      ownDkimAuthenticatesFrom(build(), FROM, { resolve: timeout, now: NOW }),
    ).rejects.toBeInstanceOf(DkimTemporaryError);
    const missing = () => Promise.reject(Object.assign(new Error('n'), { code: 'ENOTFOUND' }));
    await expect(
      ownDkimAuthenticatesFrom(build(), FROM, { resolve: missing, now: NOW }),
    ).resolves.toBe(false);
  });

  it('accepts simple body canonicalization', async () => {
    expect(await check(build({ c: 'relaxed/simple' }))).toBe(true);
  });

  it('refuses simple header canonicalization (unsupported)', async () => {
    expect(await check(build({ c: 'simple/simple' }))).toBe(false);
  });
});

describe('body canonicalization (RFC 6376 3.4.5 example)', () => {
  const body = ' C \r\nD \t E\r\n\r\n\r\n';
  it('relaxed', () => {
    expect(canonicalBody(body, 'relaxed')).toBe(' C\r\nD E\r\n');
  });
  it('simple', () => {
    expect(canonicalBody(body, 'simple')).toBe(' C \r\nD \t E\r\n');
  });
  it('empty bodies', () => {
    expect(canonicalBody('', 'simple')).toBe('\r\n');
    expect(canonicalBody('\r\n\r\n', 'relaxed')).toBe('');
  });
});

describe('helpers', () => {
  it('reads one From address', () => {
    expect(singleFromAddress(' "Ana, Example" <Ana@Example.com>')).toBe('ana@example.com');
    expect(singleFromAddress(' ana@example.com (Ana <eve@x.example>)')).toBe('ana@example.com');
    expect(singleFromAddress(' <a@example.com>, <b@example.com>')).toBeNull();
    expect(singleFromAddress(' Ana <a@example.com> <b@example.com>')).toBeNull();
    expect(singleFromAddress(' undisclosed')).toBeNull();
  });

  it('aligns by organizational domain', () => {
    expect(dkimAligned('example.com', 'mail.example.com')).toBe(true);
    expect(dkimAligned('mail.example.com', 'example.com')).toBe(true);
    expect(dkimAligned('example.net', 'example.com')).toBe(false);
    // A public suffix is never an organizational domain.
    expect(dkimAligned('co.uk', 'a.co.uk')).toBe(false);
    expect(dkimAligned('com', 'example.com')).toBe(false);
    // Private suffixes: one customer's zone never aligns with another's.
    expect(dkimAligned('evil.github.io', 'ana.github.io')).toBe(false);
    expect(dkimAligned('mail.ana.github.io', 'ana.github.io')).toBe(true);
  });

  it('splits a message, keeping folded header lines', () => {
    const { headers, body } = splitMessage('A: 1\r\n 2\r\nB: 3\r\n\r\nbody\r\n');
    expect(headers).toEqual([
      { name: 'A', value: ' 1\r\n 2' },
      { name: 'B', value: ' 3' },
    ]);
    expect(body).toBe('body\r\n');
  });
});
