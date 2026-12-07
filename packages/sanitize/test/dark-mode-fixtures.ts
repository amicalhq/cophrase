// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Synthetic email bodies for dark rendering: the shapes received mail takes (plain text sent as
 * HTML, simple formatting, newsletter tables with inline colors, mail authored on a dark page,
 * mail with its own dark-mode styles, inline images). All names and content are made up.
 */

export interface DarkModeFixture {
  id: string;
  title: string;
  /** Head `<style>` contents, if any. */
  css?: string;
  /** The `style` of `<body>`, if any. */
  bodyStyle?: string;
  /** Body contents. */
  body: string;
  /** How the fixture renders in the app's dark mode. */
  expected: 'dark' | 'paper';
}

/** A 1×1 PNG (a muted blue) that `width`/`height` attributes scale into a photo placeholder. */
const PHOTO =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkqK//DwADTwHgBtCsvgAAAABJRU5ErkJggg==';

export const DARK_MODE_FIXTURES: readonly DarkModeFixture[] = [
  {
    id: 'plain-html',
    title: 'Plain text sent as HTML',
    expected: 'dark',
    body:
      '<div dir="ltr">Hi Sam,<br><br>Thanks for the notes from Tuesday. I moved the review to ' +
      'Thursday at 10 and kept the same room.<br><br>See you then,<br>Priya</div>',
  },
  {
    id: 'simple-html',
    title: 'Simple formatting, a list, a link and a quote',
    expected: 'dark',
    body:
      '<p>Hello team,</p><p>Here is the plan for <b>next week</b>:</p>' +
      '<ul><li>Monday: finish the outline</li><li>Wednesday: <i>first draft</i></li>' +
      '<li>Friday: review</li></ul>' +
      '<p>The shared folder is <a href="https://files.example.test/plan">here</a>.</p>' +
      '<blockquote>On Monday, Jordan wrote:<br>Can we push the review by a day?</blockquote>' +
      '<p>Best,<br>Alex</p>',
  },
  {
    id: 'inline-images',
    title: 'Inline images with captions',
    expected: 'dark',
    body:
      '<p>A few photos from the site visit:</p>' +
      `<p><img src="${PHOTO}" width="180" height="110" alt="North entrance" style="border-radius:6px">` +
      ` <img src="${PHOTO}" width="180" height="110" alt="Courtyard" style="border-radius:6px"></p>` +
      '<p><small>North entrance and courtyard, taken Saturday morning.</small></p>' +
      '<p>More in the album tomorrow.</p>',
  },
  {
    id: 'hidden-preheader',
    title: 'A hidden preview line',
    expected: 'dark',
    body:
      '<span style="display:none;color:#ffffff;max-height:0;overflow:hidden">Your weekly summary is ready</span>' +
      '<p>Your weekly summary is ready. Three tasks were completed and two are due soon.</p>' +
      '<p><a href="https://app.example.test/summary">Open the summary</a></p>',
  },
  {
    id: 'adaptive',
    title: 'Mail with its own dark-mode styles',
    expected: 'dark',
    css:
      '.card{background:#ffffff;color:#1f2328;border-radius:8px;padding:16px}' +
      '.muted{color:#57606a}' +
      '@media (prefers-color-scheme: dark){' +
      '.card{background:#1c1f24;color:#e6e8eb}.muted{color:#a8b0b8}}',
    body:
      '<div class="card"><h2 style="margin:0 0 8px">Release notes</h2>' +
      '<p>Search is faster, and filters remember their last value.</p>' +
      '<p class="muted">You get this because you follow product updates.</p></div>',
  },
  {
    id: 'text-colors-only',
    title: 'Dark text colors without a background',
    expected: 'paper',
    body:
      '<div style="font-family:Georgia,serif;color:#2b2b2b"><p>Dear members,</p>' +
      '<p>The spring meeting is on the 14th in the reading room.</p></div>',
  },
  {
    id: 'nested-white-cell',
    title: 'A white cell inside a plain table, with inherited text',
    expected: 'paper',
    body:
      '<table width="100%"><tr><td><table width="100%"><tr><td bgcolor="#ffffff">' +
      '<p>Your library hold is ready for pickup until Friday.</p>' +
      '</td></tr></table></td></tr></table>',
  },
  {
    id: 'font-color',
    title: 'Text colored with a font tag',
    expected: 'paper',
    body:
      '<p>Hi Sam,</p><p><font color="#333333">The minutes from Monday are attached; ' +
      'two items carry over.</font></p>',
  },
  {
    id: 'important-color',
    title: 'An important inline text color',
    expected: 'paper',
    body:
      '<p>Reminder:</p><p style="color:#333333 !important">Bring your badge to the ' +
      'workshop on Thursday.</p>',
  },
  {
    id: 'wrapper-div',
    title: 'An outer wrapper that paints its own card',
    expected: 'paper',
    body:
      '<div style="background:#ffffff;color:#333333;padding:16px">' +
      '<p>Thanks for signing up. Your first issue arrives Monday.</p></div>',
  },
  {
    id: 'newsletter',
    title: 'Newsletter tables with inline colors',
    expected: 'paper',
    body:
      '<table width="100%" bgcolor="#f2f2f2" cellpadding="0" cellspacing="0"><tr><td align="center">' +
      '<table width="600" bgcolor="#ffffff" cellpadding="24" cellspacing="0" style="color:#333333">' +
      '<tr><td style="background:#20304a;color:#ffffff;font-size:20px">The Weekly Field Notes</td></tr>' +
      '<tr><td><h3 style="color:#20304a">Trail openings</h3>' +
      '<p>Four trails reopen this weekend after the spring repairs.</p>' +
      '<p><a href="https://news.example.test/trails" style="display:inline-block;background:#d9480f;color:#ffffff;padding:8px 14px;border-radius:4px;text-decoration:none">Read more</a></p>' +
      '<p style="color:#8a8a8a;font-size:12px">You subscribed on our website. Unsubscribe any time.</p>' +
      '</td></tr></table></td></tr></table>',
  },
  {
    id: 'dark-authored',
    title: 'Mail authored on a dark page',
    expected: 'paper',
    bodyStyle: 'background-color:#111318;color:#e8e8e8',
    body:
      '<table width="100%" cellpadding="24"><tr><td>' +
      '<h2 style="color:#ffffff">Night sky this month</h2>' +
      '<p style="color:#c9ccd1">Two meteor showers peak this month; the second is best after midnight.</p>' +
      '</td></tr></table>',
  },
];

/** The fixture as received: a full document for the sanitizer. */
export function fixtureDocument(fixture: DarkModeFixture): string {
  const head = fixture.css ? `<style>${fixture.css}</style>` : '';
  const style = fixture.bodyStyle ? ` style="${fixture.bodyStyle}"` : '';
  return `<!doctype html><html><head>${head}</head><body${style}>${fixture.body}</body></html>`;
}

/**
 * The fixture in the shape the sanitizer returns (head styles, then the body in a
 * `div.cophrase-body`), for showing it where the sanitizer cannot run, such as a browser.
 */
export function fixtureFragment(fixture: DarkModeFixture): string {
  const head = fixture.css ? `<style>${fixture.css}</style>` : '';
  const style = fixture.bodyStyle ? ` style="${fixture.bodyStyle}"` : '';
  return `${head}<div class="cophrase-body"${style}>${fixture.body}</div>`;
}
