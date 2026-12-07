// SPDX-License-Identifier: AGPL-3.0-only

// The pages a mailbox link ends on in the system browser when an app client reached this server
// over the network: the server's OAuth callback shows one of these instead of redirecting to
// `appReturnUrl`. Static text only (no script); every dynamic value is escaped.
import type { IdentityPageText } from './options.ts';

/** The neutral text of the identity pages; a host's `LinkingOptions.identityText` replaces it. */
export const DEFAULT_IDENTITY_TEXT: Required<IdentityPageText> = {
  title: 'Confirm it’s you to finish connecting your account',
  prompt: 'Confirm in this browser that you are the person using the app.',
  promptThenContinue:
    'Confirm in this browser that you are the person using the app, then continue here.',
  link: 'Confirm',
  userMismatch:
    'This browser is identified as a different person than the app that started this. Try again from CoPhrase.',
};

const MESSAGES: Record<string, string> = {
  access_denied: 'The account wasn’t connected: access was not granted.',
  account_mismatch:
    'You signed in with a different account than the one you are connecting. Try again from CoPhrase.',
  scope_missing: 'Mail access was not granted. Try again from CoPhrase and keep it selected.',
  invalid_flow: 'This sign-in expired or was already used. Try again from CoPhrase.',
  exchange_failed: 'The provider didn’t finish the sign-in. Try again from CoPhrase.',
  provider_unavailable: 'The provider is unavailable right now. Try again later.',
  client_unavailable: 'Sign-in with this provider isn’t set up on this server.',
  sign_in_required:
    'This browser couldn’t be matched to the app that started this. Try again from CoPhrase.',
};

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>CoPhrase</title></head>
<body style="font-family:system-ui,sans-serif;margin:3rem;max-width:36rem"><h1 style="font-size:1.25rem">${escapeHtml(title)}</h1>${body}</body></html>`;
}

/** A link-rule refusal's account and, for one in another workspace, that workspace's name. */
export interface LinkRefusalDetail {
  address: string;
  workspaceName?: string;
}

/**
 * After the callback: `error` null when the mailbox was linked, else a link error code. A
 * link-rule refusal (`mailbox_linked_elsewhere`, `mailbox_linked_by_member`) says where the
 * account already is, naming nobody.
 */
export function linkResultPage(
  error: string | null,
  detail?: LinkRefusalDetail,
  text: IdentityPageText = {},
): string {
  if (error === null) {
    return page(
      'Your account is connected',
      '<p data-result="linked">You can return to CoPhrase. The account appears there in a moment.</p>',
    );
  }
  if (error === 'mailbox_linked_elsewhere' && detail) {
    const workspace = detail.workspaceName ?? 'another workspace';
    return page(
      `Already connected in ${workspace}`,
      `<p data-result="${error}">${escapeHtml(
        `${detail.address} is connected in ${workspace}, and its mail already shows in All inboxes. A mailbox lives in one workspace at a time. To use it here, unlink it in ${workspace} first.`,
      )}</p><p>You can return to CoPhrase.</p>`,
    );
  }
  if (error === 'mailbox_linked_by_member' && detail) {
    return page(
      'Already connected in this workspace',
      `<p data-result="${error}">${escapeHtml(
        `${detail.address} is already connected in this workspace.`,
      )}</p><p>You can return to CoPhrase.</p>`,
    );
  }
  const message =
    error === 'user_mismatch'
      ? (text.userMismatch ?? DEFAULT_IDENTITY_TEXT.userMismatch)
      : (MESSAGES[error] ?? 'The account couldn’t be connected. Try again from CoPhrase.');
  return page(
    'The account wasn’t connected',
    `<p data-result="${escapeHtml(error)}">${escapeHtml(message)}</p><p>You can return to CoPhrase.</p>`,
  );
}

/**
 * The browser has no caller on this server: it identifies itself at `signInUrl` (in a new tab
 * when that is on another origin), then continues, which loads the callback again. The flow is
 * still pending.
 */
export function identifyPage(
  signInUrl: string,
  returnsHere: boolean,
  text: IdentityPageText = {},
): string {
  const { title, prompt, promptThenContinue, link } = { ...DEFAULT_IDENTITY_TEXT, ...text };
  // A page on the same origin comes back to the callback by itself.
  if (returnsHere) {
    return page(
      title,
      `<p data-result="sign_in">${escapeHtml(prompt)}</p>
<p><a href="${escapeHtml(signInUrl)}">${escapeHtml(link)}</a></p>`,
    );
  }
  return page(
    title,
    `<p data-result="sign_in">${escapeHtml(promptThenContinue)}</p>
<p><a href="${escapeHtml(signInUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(link)}</a></p>
<p><a href="" data-action="continue">Continue</a></p>`,
  );
}
