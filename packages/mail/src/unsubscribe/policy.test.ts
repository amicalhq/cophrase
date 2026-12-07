// SPDX-License-Identifier: AGPL-3.0-only

// One-click decisions over raw headers signed in the test with real keys; DNS is a table.
import { createHash, generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MAX_VERIFIED_SIGNATURES, relaxedHeader, signedData, type RawHeader } from './dkim.ts';
import { listHeadersFrom, parseListId } from './headers.ts';
import {
  DEFAULT_RECEIVER_TRUST,
  checkHostname,
  oneClickVerdict,
  parseAuthenticationResults,
  unsubscribeMethod,
} from './policy.ts';

const GMAIL = DEFAULT_RECEIVER_TRUST.gmail;
const H = 'from:to:subject:date:list-unsubscribe:list-unsubscribe-post:list-id';
const URL_OK = 'https://news.example.com/u/123?t=tok';

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ed = generateKeyPairSync('ed25519');
const attacker = generateKeyPairSync('rsa', { modulusLength: 2048 });

const spki = (key: KeyObject) => key.export({ format: 'der', type: 'spki' });
const DNS: Record<string, string[]> = {
  's1._domainkey.news.example.com': [`v=DKIM1; k=rsa; p=${spki(rsa.publicKey).toString('base64')}`],
  // Ed25519 records carry the raw 32-byte key (RFC 8463).
  'e1._domainkey.news.example.com': [
    `v=DKIM1; k=ed25519; p=${spki(ed.publicKey).subarray(12).toString('base64')}`,
  ],
  'old._domainkey.news.example.com': ['v=DKIM1; k=rsa; p='],
  'test._domainkey.news.example.com': [
    `v=DKIM1; k=rsa; t=y; p=${spki(rsa.publicKey).toString('base64')}`,
  ],
};
const lookups: string[] = [];
const resolveTxt = (name: string) => {
  lookups.push(name);
  const records = DNS[name];
  return records ? Promise.resolve(records) : Promise.reject(new Error('ENOTFOUND'));
};

function message(): RawHeader[] {
  return [
    { name: 'From', value: 'Example News <news@news.example.com>' },
    { name: 'To', value: 'sam@gmail.example' },
    { name: 'Subject', value: 'This week' },
    { name: 'Date', value: 'Tue, 03 Nov 2026 10:00:00 +0000' },
    { name: 'List-Unsubscribe', value: `<mailto:unsub@news.example.com>, <${URL_OK}>` },
    { name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' },
    { name: 'List-Id', value: 'Example News <news.example.com>' },
  ];
}

interface SignOptions {
  d?: string;
  s?: string;
  h?: string;
  key?: KeyObject;
  ed25519?: boolean;
  x?: number;
  /** Extra tags before `h=` (e.g. `t=...; i=...;`). */
  tags?: string;
}

/** Prepends a DKIM-Signature over `headers` (relaxed/relaxed). */
function signed(headers: RawHeader[], options: SignOptions = {}): RawHeader[] {
  const ed25519 = options.ed25519 ?? false;
  const h = options.h ?? H;
  const value =
    `v=1; a=${ed25519 ? 'ed25519-sha256' : 'rsa-sha256'}; c=relaxed/relaxed; ` +
    `d=${options.d ?? 'news.example.com'}; s=${options.s ?? (ed25519 ? 'e1' : 's1')}; ` +
    `${options.x ? `x=${options.x}; ` : ''}${options.tags ?? ''}h=${h}; bh=47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=; b=`;
  const data = Buffer.from(signedData(headers, { name: 'DKIM-Signature', value }, h.split(':')));
  const b = ed25519
    ? cryptoSign(null, createHash('sha256').update(data).digest(), options.key ?? ed.privateKey)
    : cryptoSign('sha256', data, options.key ?? rsa.privateKey);
  return [{ name: 'DKIM-Signature', value: value + b.toString('base64') }, ...headers];
}

const PASS = 'mx.google.com; dkim=pass header.i=@news.example.com header.s=s1; spf=pass';
const received = (headers: RawHeader[], results = PASS): RawHeader[] => [
  { name: 'Authentication-Results', value: results },
  ...headers,
];

const judge = (headers: RawHeader[], trust = GMAIL) =>
  oneClickVerdict(headers, trust, { resolveTxt });

describe('ingest', () => {
  it('stores the list id and validated targets', () => {
    const stored = listHeadersFrom(message());
    expect(stored.listId).toBe('news.example.com');
    expect(stored.unsubscribe).toEqual({
      https: URL_OK,
      mailto: 'mailto:unsub@news.example.com',
      oneClick: true,
    });
  });

  it('drops http, IP-literal and credential URLs', () => {
    for (const uri of [
      'http://a.example.com/u',
      'https://10.0.0.1/u',
      'https://u:p@a.example.com/u',
      'javascript:alert(1)',
    ]) {
      const list = [{ name: 'List-Unsubscribe', value: `<${uri}>` }];
      expect(listHeadersFrom(list).unsubscribe).toBeNull();
    }
  });

  it('accepts IDN top-level domains and still refuses non-DNS names', () => {
    expect(checkHostname('news.xn--p1ai')).toBeNull();
    expect(checkHostname('xn--80ak6aa92e.xn--90ais')).toBeNull();
    expect(checkHostname('news.example')).toBeNull();
    expect(checkHostname('news.xn--')).toBe('invalid_url');
    expect(checkHostname('news.123')).not.toBeNull();
    expect(checkHostname('printer.local')).toBe('ip_literal');
  });

  it('parses list ids', () => {
    expect(parseListId('<a.example.com>')).toBe('a.example.com');
    expect(parseListId('x y')).toBeNull();
  });
});

describe('relaxed canonicalization', () => {
  it('matches RFC 6376 section 3.4.5', () => {
    expect(relaxedHeader('A', ' X')).toBe('a:X');
    expect(relaxedHeader('B ', ' Y\t\r\n\tZ  ')).toBe('b:Y Z');
  });
});

describe('one-click verdict', () => {
  it('verifies an RSA signature covering both headers', async () => {
    expect(await judge(received(signed(message())))).toEqual({ kind: 'verified', https: URL_OK });
  });

  it('verifies an Ed25519 signature', async () => {
    const headers = received(
      signed(message(), { ed25519: true }),
      'mx.google.com; dkim=pass header.d=news.example.com',
    );
    expect((await judge(headers)).kind).toBe('verified');
  });

  it('refuses a List-Unsubscribe changed after signing', async () => {
    const headers = signed(message()).map((h) =>
      h.name === 'List-Unsubscribe' ? { ...h, value: '<https://attacker.example/x>' } : h,
    );
    expect(await judge(received(headers))).toEqual({
      kind: 'refused',
      reason: 'headers_not_signed',
    });
  });

  it('refuses a signature that does not cover List-Unsubscribe-Post', async () => {
    const headers = received(signed(message(), { h: 'from:to:subject:list-unsubscribe' }));
    expect(await judge(headers)).toEqual({ kind: 'refused', reason: 'headers_not_signed' });
  });

  it.each(['List-Unsubscribe', 'List-Unsubscribe-Post'])(
    'refuses a second %s added above the signed one',
    async (name) => {
      const value =
        name === 'List-Unsubscribe'
          ? '<https://attacker.example/steal>'
          : 'List-Unsubscribe=One-Click';
      const [signature, ...rest] = signed(message());
      const headers = received([signature!, { name, value }, ...rest]);
      expect(await judge(headers)).toEqual({ kind: 'refused', reason: 'repeated_headers' });
    },
  );

  it('accepts an oversigned header; a copy added above it breaks the signature', async () => {
    const h = `${H}:list-unsubscribe:list-unsubscribe-post`;
    const genuine = signed(message(), { h });
    expect((await judge(received(genuine))).kind).toBe('verified');
    const [signature, ...rest] = genuine;
    const added = [
      signature!,
      { name: 'List-Unsubscribe', value: '<https://attacker.example/x>' },
      ...rest,
    ];
    expect((await judge(received(added))).kind).toBe('refused');
  });

  it('does not trust a forged DKIM-Signature with the same d= (wrong key)', async () => {
    const forged = signed(message(), { key: attacker.privateKey });
    expect(await judge(received(forged))).toEqual({
      kind: 'refused',
      reason: 'headers_not_signed',
    });
  });

  it('a genuine signature without the headers plus forged ones listing them: refused', async () => {
    let headers = signed(message(), { h: 'from:to:subject' });
    for (let i = 0; i < MAX_VERIFIED_SIGNATURES - 1; i += 1) {
      headers = signed(headers, { key: attacker.privateKey });
    }
    expect(await judge(received(headers))).toEqual({
      kind: 'refused',
      reason: 'headers_not_signed',
    });
  });

  it('refuses more signatures than it verifies, so none can be crowded out', async () => {
    let headers = signed(message());
    for (let i = 0; i < MAX_VERIFIED_SIGNATURES; i += 1) {
      headers = [
        {
          name: 'DKIM-Signature',
          value: `v=1; a=rsa-sha256; c=relaxed/relaxed; d=news.example.com; s=s1; h=${H}; bh=x; b=AAAA${i}`,
        },
        ...headers,
      ];
    }
    expect(await judge(received(headers))).toEqual({
      kind: 'refused',
      reason: 'too_many_signatures',
    });
  });

  it('refuses revoked keys, missing DNS records and expired signatures', async () => {
    expect((await judge(received(signed(message(), { s: 'old' })))).kind).toBe('refused');
    expect((await judge(received(signed(message(), { s: 'nope' })))).kind).toBe('refused');
    const expired = signed(message(), { x: Math.floor(Date.now() / 1000) - 60 });
    expect((await judge(received(expired))).kind).toBe('refused');
  });

  it('needs DKIM pass for the signing domain in the receiving header', async () => {
    const fail = received(signed(message()), 'mx.google.com; dkim=fail header.d=news.example.com');
    expect(await judge(fail)).toEqual({ kind: 'refused', reason: 'no_dkim_pass' });
    const other = received(signed(message()), 'mx.google.com; dkim=pass header.d=other.example');
    expect(await judge(other)).toEqual({ kind: 'refused', reason: 'headers_not_signed' });
  });

  it('ignores a forged lower Authentication-Results', async () => {
    const headers = [
      { name: 'Authentication-Results', value: 'mx.google.com; dkim=none' },
      ...received(signed(message())),
    ];
    expect(await judge(headers)).toEqual({ kind: 'refused', reason: 'no_dkim_pass' });
  });

  it('refuses a top-most header from a server the mailbox does not trust', async () => {
    const headers = [
      {
        name: 'Authentication-Results',
        value: 'relay.attacker.example; dkim=pass header.d=news.example.com',
      },
      ...received(signed(message())),
    ];
    expect(await judge(headers)).toEqual({ kind: 'refused', reason: 'untrusted_receiver' });
  });

  it("accepts Exchange Online's header without an authserv-id only for Microsoft", async () => {
    const headers = received(
      signed(message()),
      'spf=pass (sender IP is 1.2.3.4) smtp.mailfrom=news.example.com; dkim=pass (signature was verified) header.d=news.example.com;dmarc=pass action=none header.from=news.example.com',
    );
    expect((await judge(headers, DEFAULT_RECEIVER_TRUST.microsoft)).kind).toBe('verified');
    expect(await judge(headers, GMAIL)).toEqual({ kind: 'refused', reason: 'untrusted_receiver' });
  });

  it('trusts nobody for IMAP by default, and refuses without headers', async () => {
    expect(await judge(received(signed(message())), DEFAULT_RECEIVER_TRUST.imap)).toEqual({
      kind: 'refused',
      reason: 'untrusted_receiver',
    });
    expect(await oneClickVerdict(null, GMAIL)).toEqual({ kind: 'refused', reason: 'no_headers' });
  });

  it('parses comments and quoted strings', () => {
    expect(
      parseAuthenticationResults(
        'mx.google.com (a (nested) comment); dkim=pass (ok; really) header.d="news.example.com"',
      ),
    ).toEqual({
      authservId: 'mx.google.com',
      results: [
        {
          method: 'dkim',
          result: 'pass',
          props: {},
          quotedProps: { 'header.d': 'news.example.com' },
        },
      ],
    });
  });
});

describe('DKIM key and tag checks', () => {
  it('looks up keys only for domains the receiver passed', async () => {
    lookups.length = 0;
    const headers = received(signed(signed(message()), { d: 'attacker.example', s: 'x' }));
    expect((await judge(headers)).kind).toBe('verified');
    expect(lookups).toEqual(['s1._domainkey.news.example.com']);
  });

  it('refuses testing keys (t=y)', async () => {
    expect((await judge(received(signed(message(), { s: 'test' })))).kind).toBe('refused');
  });

  it('refuses a signing time in the future', async () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    const headers = received(signed(message(), { tags: `t=${future}; ` }));
    expect((await judge(headers)).kind).toBe('refused');
    const past = Math.floor(Date.now() / 1000) - 60;
    expect((await judge(received(signed(message(), { tags: `t=${past}; ` })))).kind).toBe(
      'verified',
    );
  });

  it('needs i= in the signing domain', async () => {
    const bad = received(signed(message(), { tags: 'i=@attacker.example; ' }));
    expect((await judge(bad)).kind).toBe('refused');
    const good = received(signed(message(), { tags: 'i=news@mail.news.example.com; ' }));
    expect((await judge(good)).kind).toBe('verified');
  });
});

describe('unsubscribe method', () => {
  const stored = listHeadersFrom(message()).unsubscribe!;

  it('posts only to the verified URI, else opens the browser, else mailto/none', () => {
    expect(unsubscribeMethod(stored, { kind: 'verified', https: URL_OK }).kind).toBe('one_click');
    expect(unsubscribeMethod(stored, { kind: 'refused', reason: 'untrusted_receiver' }).kind).toBe(
      'browser',
    );
    const mailtoOnly = listHeadersFrom([
      { name: 'List-Unsubscribe', value: '<mailto:u@a.example.com>' },
    ]).unsubscribe;
    expect(unsubscribeMethod(mailtoOnly, { kind: 'refused', reason: 'no_one_click' })).toEqual({
      kind: 'unavailable',
      reason: 'mailto_only',
    });
    expect(unsubscribeMethod(null, { kind: 'refused', reason: 'no_headers' })).toEqual({
      kind: 'unavailable',
      reason: 'none',
    });
  });

  it('opens a port-8443 target in the browser instead of posting to it', () => {
    const odd = { ...stored, https: 'https://news.example.com:8443/u' };
    expect(unsubscribeMethod(odd, { kind: 'verified', https: odd.https }).kind).toBe('browser');
  });
});
