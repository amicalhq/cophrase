// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_RECEIVER_TRUST,
  ICLOUD_RECEIVER_TRUST,
  canAuthenticate,
  configureReceiverTrust,
  decisionApplies,
  fromAuthenticated,
  parseAuthenticationResults,
  trustFor,
} from './auth-results.ts';

const AR = (value: string) => ({ name: 'Authentication-Results', value });
const gmail = DEFAULT_RECEIVER_TRUST.gmail;
const FROM = 'ana@mail.corp.example';

describe('From authentication', () => {
  it.each([
    [
      'DMARC pass for the From domain',
      'mx.google.com; dmarc=pass header.from=mail.corp.example',
      true,
    ],
    ['aligned DKIM pass (parent domain)', 'mx.google.com; dkim=pass header.d=corp.example', true],
    ['DKIM pass for another domain', 'mx.google.com; dkim=pass header.d=mailer.example', false],
    [
      'DMARC pass for a different domain',
      'mx.google.com; dmarc=pass header.from=other.example',
      false,
    ],
    ['DMARC fail', 'mx.google.com; dmarc=fail header.from=mail.corp.example', false],
    [
      'DMARC fail beside an aligned DKIM pass',
      'mx.google.com; dkim=pass header.d=corp.example; dmarc=fail header.from=mail.corp.example',
      false,
    ],
    [
      'two DMARC results that disagree',
      'mx.google.com; dmarc=pass header.from=mail.corp.example; dmarc=fail header.from=mail.corp.example',
      false,
    ],
    [
      'header.from smuggled in a quoted string',
      'mx.google.com; dmarc=pass header.from="mail.corp.example"',
      false,
    ],
    [
      'a result smuggled in a quoted string',
      'mx.google.com; spf=none smtp.mailfrom="x; dmarc=pass header.from=mail.corp.example"',
      false,
    ],
    [
      'a result smuggled in a comment',
      'mx.google.com; dmarc=fail (; dmarc=pass header.from=mail.corp.example) header.from=mail.corp.example',
      false,
    ],
    ['an untrusted receiver', 'evil.example; dmarc=pass header.from=mail.corp.example', false],
    ['a quoted authserv-id', '"mx.google.com"; dmarc=pass header.from=mail.corp.example', false],
  ])('%s', (_name, value, expected) => {
    expect(fromAuthenticated([AR(value)], FROM, gmail)).toBe(expected);
  });

  it('reads only the top-most header', () => {
    const headers = [
      AR('mx.google.com; dmarc=none'),
      AR('mx.google.com; dmarc=pass header.from=mail.corp.example'),
    ];
    expect(fromAuthenticated(headers, FROM, gmail)).toBe(false);
    expect(fromAuthenticated([], FROM, gmail)).toBe(false);
  });

  it("trusts Exchange Online's header only for Microsoft mailboxes", () => {
    const headers = [
      AR(
        'spf=pass (sender IP is 1.2.3.4) smtp.mailfrom=corp.example; dmarc=pass action=none header.from=corp.example',
      ),
    ];
    expect(fromAuthenticated(headers, 'ana@corp.example', DEFAULT_RECEIVER_TRUST.microsoft)).toBe(
      true,
    );
    expect(fromAuthenticated(headers, 'ana@corp.example', gmail)).toBe(false);
  });

  it("trusts Outlook.com's header (authserv-id and version) only for Microsoft mailboxes", () => {
    const headers = [
      AR(
        'mx.microsoft.com 1; spf=pass (sender IP is 1.2.3.4) smtp.mailfrom=gmail.com; dkim=pass (signature was verified) header.d=google.com;dkim=pass (signature was verified) header.d=gmail.com;dmarc=pass action=none header.from=gmail.com;compauth=pass reason=100',
      ),
    ];
    expect(fromAuthenticated(headers, 'sender@gmail.com', DEFAULT_RECEIVER_TRUST.microsoft)).toBe(
      true,
    );
    expect(fromAuthenticated(headers, 'sender@gmail.com', gmail)).toBe(false);
    expect(fromAuthenticated(headers, 'sender@gmail.com', DEFAULT_RECEIVER_TRUST.imap)).toBe(false);
    expect(fromAuthenticated(headers, 'ana@corp.example', DEFAULT_RECEIVER_TRUST.microsoft)).toBe(
      false,
    );
  });

  describe("Microsoft's authserv-id, adversarially", () => {
    const microsoft = DEFAULT_RECEIVER_TRUST.microsoft;
    const PASS = 'dmarc=pass action=none header.from=mail.corp.example';
    const FAIL = 'dmarc=fail action=oreject header.from=mail.corp.example';

    it.each([
      ['exact id with version', `mx.microsoft.com 1; ${PASS}`, true],
      ['exact id without version', `mx.microsoft.com; ${PASS}`, true],
      ['id in another case (ids are domain names)', `MX.Microsoft.COM 1; ${PASS}`, true],
      ['id followed by a comment', `mx.microsoft.com (EOP) 1; ${PASS}`, true],
      ['folded header value', `mx.microsoft.com\r\n 1;\r\n ${PASS}`, true],
      ['look-alike subdomain', `mx.microsoft.com.evil.example 1; ${PASS}`, false],
      ['look-alike parent', `evil.mx.microsoft.com 1; ${PASS}`, false],
      ['look-alike with a hyphen', `mx-microsoft.com 1; ${PASS}`, false],
      ['trailing dot', `mx.microsoft.com. 1; ${PASS}`, false],
      ['id only in a comment', `evil.example (mx.microsoft.com) 1; ${PASS}`, false],
      ['quoted id', `"mx.microsoft.com" 1; ${PASS}`, false],
      [
        'id in a later segment: an id-less header (accepted as Exchange Online’s form)',
        `${PASS}; mx.microsoft.com 1`,
        true,
      ],
      [
        "Microsoft's compauth alone is no authentication",
        'mx.microsoft.com 1; compauth=pass reason=100',
        false,
      ],
      [
        'compauth pass beside a DMARC fail',
        `mx.microsoft.com 1; ${FAIL}; compauth=pass reason=130`,
        false,
      ],
      [
        "Microsoft's bestguesspass is not a pass",
        'mx.microsoft.com 1; dmarc=bestguesspass action=none header.from=mail.corp.example',
        false,
      ],
      [
        'DMARC pass for the From domain beside another for a different one',
        `mx.microsoft.com 1; ${PASS}; dmarc=pass header.from=evil.example`,
        false,
      ],
      ['aligned DKIM without DMARC', 'mx.microsoft.com 1; dkim=pass header.d=corp.example', true],
      [
        'id-less form (Exchange Online) with the From domain in a comment only',
        'spf=pass smtp.mailfrom=evil.example; dmarc=pass (header.from=mail.corp.example) header.from=evil.example',
        false,
      ],
    ])('%s', (_name, value, expected) => {
      expect(fromAuthenticated([AR(value)], FROM, microsoft)).toBe(expected);
    });

    it('reads only the top-most header, so a forged one below the receiver’s is ignored', () => {
      const forged = AR(`mx.microsoft.com 1; ${PASS}`);
      expect(fromAuthenticated([AR(`mx.microsoft.com 1; ${FAIL}`), forged], FROM, microsoft)).toBe(
        false,
      );
      expect(fromAuthenticated([AR(FAIL), forged], FROM, microsoft)).toBe(false);
      expect(
        fromAuthenticated([AR('mx.microsoft.com 1; dmarc=none'), forged], FROM, microsoft),
      ).toBe(false);
    });

    it('ignores headers Microsoft renamed or that only resemble Authentication-Results', () => {
      const value = `mx.microsoft.com 1; ${PASS}`;
      for (const name of [
        'Authentication-Results-Original',
        'X-Authentication-Results',
        'ARC-Authentication-Results',
        'Authentication-Results2',
        'Original-Authentication-Results',
      ]) {
        expect(fromAuthenticated([{ name, value }], FROM, microsoft)).toBe(false);
      }
      // A renamed (forged) header above the receiver's own does not shadow it.
      expect(
        fromAuthenticated(
          [{ name: 'Authentication-Results-Original', value }, AR(`mx.microsoft.com 1; ${FAIL}`)],
          FROM,
          microsoft,
        ),
      ).toBe(false);
    });

    it('accepts the id exactly as widely as a missing one: the same forgery is judged the same', () => {
      // A header an attacker could get to the top would pass with or without the id, so trusting
      // the id adds nothing to what `allowMissingId` already accepted; the receiver prepending
      // its own header is what keeps forgeries off the top.
      for (const value of [`mx.microsoft.com 1; ${PASS}`, PASS]) {
        expect(fromAuthenticated([AR(value)], FROM, microsoft)).toBe(true);
        expect(fromAuthenticated([AR(value)], FROM, gmail)).toBe(false);
        expect(fromAuthenticated([AR(value)], FROM, DEFAULT_RECEIVER_TRUST.imap)).toBe(false);
        expect(
          fromAuthenticated([AR(value)], FROM, {
            authservIds: ['mx.google.com'],
            allowMissingId: false,
          }),
        ).toBe(false);
      }
      // A host that trusts Microsoft's id but not the id-less form rejects Exchange Online's.
      const idOnly = { authservIds: ['mx.microsoft.com'], allowMissingId: false };
      expect(fromAuthenticated([AR(`mx.microsoft.com 1; ${PASS}`)], FROM, idOnly)).toBe(true);
      expect(fromAuthenticated([AR(PASS)], FROM, idOnly)).toBe(false);
    });

    it('a result token that looks like the id is a result, not an authserv-id', () => {
      // `mx.microsoft.com=pass` starts a result, so the header is id-less: accepted only where
      // the id-less form is (unchanged by trusting the id).
      const value = `mx.microsoft.com=pass; ${PASS}`;
      expect(fromAuthenticated([AR(value)], FROM, microsoft)).toBe(true);
      expect(
        fromAuthenticated([AR(value)], FROM, {
          authservIds: ['mx.microsoft.com'],
          allowMissingId: false,
        }),
      ).toBe(false);
    });
  });

  it('keeps quoted values out of identity properties', () => {
    expect(
      parseAuthenticationResults(
        'mx.google.com (a (nested) comment); dkim=pass (ok; really) header.d="a.example"',
      ),
    ).toEqual({
      authservId: 'mx.google.com',
      results: [
        { method: 'dkim', result: 'pass', props: {}, quotedProps: { 'header.d': 'a.example' } },
      ],
    });
  });
});

describe('decisionApplies', () => {
  it('fails closed when unknown, and uses the address where nothing can authenticate', () => {
    expect(decisionApplies(true, gmail)).toBe(true);
    expect(decisionApplies(false, gmail)).toBe(false);
    expect(decisionApplies(null, gmail)).toBe(false);
    expect(decisionApplies(null, DEFAULT_RECEIVER_TRUST.imap)).toBe(true);
  });
});

describe('per-mailbox trust', () => {
  afterEach(() => configureReceiverTrust(undefined));

  it('trusts iCloud only for an IMAP mailbox on its server', () => {
    const icloud = {
      provider: 'imap' as const,
      providerConfig: { imap: { host: 'imap.mail.me.com' } },
    };
    expect(trustFor(icloud)).toBe(ICLOUD_RECEIVER_TRUST);
    expect(trustFor({ ...icloud, providerConfig: { imap: { host: 'IMAP.Mail.Me.com.' } } })).toBe(
      ICLOUD_RECEIVER_TRUST,
    );
    expect(
      trustFor({ provider: 'imap', providerConfig: { imap: { host: 'imap.fastmail.com' } } }),
    ).toBe(DEFAULT_RECEIVER_TRUST.imap);
    expect(trustFor({ provider: 'imap', providerConfig: {} })).toBe(DEFAULT_RECEIVER_TRUST.imap);
    expect(trustFor({ provider: 'imap' })).toBe(DEFAULT_RECEIVER_TRUST.imap);
    expect(
      trustFor({ provider: 'gmail', providerConfig: { imap: { host: 'imap.mail.me.com' } } }),
    ).toBe(DEFAULT_RECEIVER_TRUST.gmail);
    expect(canAuthenticate(trustFor(icloud))).toBe(true);
    expect(canAuthenticate(trustFor({ provider: 'imap' }))).toBe(false);
  });

  it("lets a host's configured override win", () => {
    const custom = { authservIds: ['mx.example'], allowMissingId: false };
    configureReceiverTrust({ imap: custom });
    expect(
      trustFor({ provider: 'imap', providerConfig: { imap: { host: 'imap.mail.me.com' } } }),
    ).toBe(custom);
  });
});

describe('iCloud receiver block', () => {
  const FROM_GMAIL = 'sender@gmail.com';
  /** As iCloud writes it (from a real message): one header per method, SPF last. */
  const block = (from = 'gmail.com', dmarc = 'pass') => [
    { name: 'Received', value: 'from p00-icloudmta-smtpin by p71-mailgateway-smtp' },
    { name: 'X-Apple-UUID', value: '9f4163ea' },
    { name: 'Received', value: 'from mail-ot1-f70.google.com by p00-icloudmta-smtpin' },
    AR('bimi.icloud.com; bimi=skipped reason="insufficient dmarc"'),
    AR('arc.icloud.com; arc=none'),
    AR(`dmarc.icloud.com; dmarc=${dmarc} header.from=${from}`),
    AR('dkim-verifier.icloud.com; dkim=pass header.d=google.com header.i=@google.com'),
    AR(`dkim-verifier.icloud.com; dkim=pass header.d=${from} header.i=@${from}`),
    { name: 'Received-SPF', value: 'pass (spf.icloud.com: domain of x designates y)' },
    AR('spf.icloud.com; spf=pass (spf.icloud.com: x) smtp.mailfrom=sender@gmail.com'),
    { name: 'Received', value: 'by mail-ot1-f70.google.com with SMTP' },
  ];
  const auth = (headers: { name: string; value: string }[], from = FROM_GMAIL) =>
    fromAuthenticated(headers, from, ICLOUD_RECEIVER_TRUST);

  it("reads iCloud's whole block, down to its SPF header", () => {
    expect(auth(block())).toBe(true);
    expect(auth(block('gmail.com', 'fail'))).toBe(false);
    expect(auth(block('evil.example'))).toBe(false);
    // The other receivers' rules never read iCloud's block.
    expect(fromAuthenticated(block(), FROM_GMAIL, DEFAULT_RECEIVER_TRUST.imap)).toBe(false);
    expect(fromAuthenticated(block(), FROM_GMAIL, gmail)).toBe(false);
  });

  it("never reads a sender's headers below iCloud's block", () => {
    // A failing message whose sender pre-inserted a passing block of its own: iCloud does not
    // remove or rename it, but its own block closes first.
    const forged = [
      AR('dmarc.icloud.com; dmarc=pass header.from=evil.example'),
      AR('dkim-verifier.icloud.com; dkim=pass header.d=evil.example'),
      AR('spf.icloud.com; spf=pass smtp.mailfrom=ana@evil.example'),
    ];
    const real = block('evil.example', 'fail');
    expect(auth([...real, ...forged], 'ana@evil.example')).toBe(false);
    // Even right below the SPF header, with nothing between.
    const at = real.findIndex((header) => header.value.startsWith('spf.icloud.com'));
    expect(auth([...real.slice(0, at + 1), ...forged], 'ana@evil.example')).toBe(false);
  });

  it('refuses a block without its closing SPF header, or with a foreign header in it', () => {
    // As delivered for mail submitted through iCloud with pre-inserted headers: no block of
    // iCloud's own, so the top-most headers are the sender's.
    const submitted = [
      AR('dmarc.icloud.com; dmarc=pass header.from=gmail.com'),
      AR('dkim-verifier.icloud.com; dkim=pass header.d=gmail.com'),
      AR('icloud.com; dmarc=pass header.from=gmail.com'),
      AR('mx.forged.example; dkim=pass header.d=gmail.com'),
    ];
    expect(auth(submitted)).toBe(false);
    expect(auth(block().filter((header) => !header.value.startsWith('spf.icloud.com')))).toBe(
      false,
    );
    const foreign = block();
    foreign.splice(4, 0, AR('mx.google.com; dmarc=pass header.from=gmail.com'));
    expect(auth(foreign)).toBe(false);
    // An id-less header is never Apple's.
    const idless = block();
    idless.splice(4, 0, AR('dmarc=pass header.from=gmail.com'));
    expect(auth(idless)).toBe(false);
    expect(auth([])).toBe(false);
  });
});
