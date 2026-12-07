// SPDX-License-Identifier: AGPL-3.0-only

// The callback pages a browser sees when an app client's mailbox link ends there: neutral text by
// default, the host's identity text when given, every value escaped.
import { describe, expect, it } from 'vitest';
import { DEFAULT_IDENTITY_TEXT, identifyPage, linkResultPage } from './return-page.ts';

describe('mailbox link pages', () => {
  it('points the browser at the identity URL with neutral text by default', () => {
    const here = identifyPage('https://app.example/who?next=%2Fcb', true);
    expect(here).toContain(`<p data-result="sign_in">${DEFAULT_IDENTITY_TEXT.prompt}</p>`);
    expect(here).toContain(`href="https://app.example/who?next=%2Fcb">Confirm</a>`);
    expect(here).not.toContain('data-action="continue"');
    const elsewhere = identifyPage('https://id.example/', false);
    expect(elsewhere).toContain(DEFAULT_IDENTITY_TEXT.promptThenContinue);
    expect(elsewhere).toContain('target="_blank"');
    expect(elsewhere).toContain('data-action="continue"');
  });

  it("uses the host's text, escaped", () => {
    const text = { title: 'Log in <now>', prompt: 'Log in here.', link: 'Log in' };
    const page = identifyPage('https://id.example/', true, text);
    expect(page).toContain('<h1 style="font-size:1.25rem">Log in &lt;now&gt;</h1>');
    expect(page).toContain('<p data-result="sign_in">Log in here.</p>');
    expect(page).toContain('>Log in</a>');
  });

  it('says the browser belongs to someone else, in the host text when given', () => {
    expect(linkResultPage('user_mismatch')).toContain(DEFAULT_IDENTITY_TEXT.userMismatch);
    expect(linkResultPage('user_mismatch', undefined, { userMismatch: 'Someone else.' })).toContain(
      '<p data-result="user_mismatch">Someone else.</p>',
    );
    expect(linkResultPage(null)).toContain('data-result="linked"');
  });
});
