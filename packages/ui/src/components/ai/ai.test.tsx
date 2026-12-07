// SPDX-License-Identifier: AGPL-3.0-only

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AiApprovalCard } from './cards.tsx';
import { AiPlainText } from './conversation.tsx';
import { AiUnavailableState } from './dock.tsx';

const send = {
  from: 'Sam <sam@example.test>',
  to: ['Ana Lee <ana@example.test>', 'ops@example.test'],
  cc: [],
  bcc: [],
  subject: 'Re: Plan',
  body: 'Thursday works.\nSee you.',
  bodyTruncated: true,
  attachments: [],
  newRecipients: ['ana@example.test'],
  needsManualSend: false,
};

describe('AiApprovalCard', () => {
  it('shows a send exactly, highlights new recipients and flags a shortened preview', () => {
    const html = renderToStaticMarkup(
      <AiApprovalCard
        title="Send this email"
        effect="Sends"
        reason="Sending always asks."
        send={send}
        state="pending"
      />,
    );
    expect(html).toContain('data-testid="ai-new-recipient"');
    expect(html.match(/data-testid="ai-new-recipient"/g)).toHaveLength(1);
    expect(html).toContain('Ana Lee &lt;ana@example.test&gt;');
    expect(html).toContain('Re: Plan');
    expect(html).toContain('Thursday works.\nSee you.');
    expect(html).toContain('data-testid="ai-send-truncated"');
    // No always-allow handler: the button is not rendered.
    expect(html).not.toContain('ai-always-allow');
  });

  it('points a draft only the user can send to the composer, without Send', () => {
    const html = renderToStaticMarkup(
      <AiApprovalCard
        title="Send this email"
        effect="Sends"
        reason="Sending always asks."
        send={{ ...send, needsManualSend: true }}
        state="pending"
        onOpenDraft={() => {}}
      />,
    );
    expect(html).toContain('data-testid="ai-needs-manual-send"');
    expect(html).toContain('Open in composer');
    expect(html).not.toContain('data-testid="ai-approve"');
  });

  it('renders model text as text, never markup', () => {
    const html = renderToStaticMarkup(
      <AiPlainText
        segments={[{ kind: 'text', text: '<img src=x onerror=alert(1)> [link](https://x)' }]}
      />,
    );
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<a ');
  });

  it('keeps a citation marker on the line of the word and punctuation around it', () => {
    const html = renderToStaticMarkup(
      <AiPlainText
        segments={[
          { kind: 'text', text: 'The total is final at 42k' },
          { kind: 'cite', index: 0 },
          { kind: 'cite', index: 1 },
          { kind: 'text', text: '. Sign off by Friday.' },
        ]}
        renderCite={(index) => <b>{index + 1}</b>}
      />,
    );
    expect(html).toContain(
      'The total is final at <span class="whitespace-nowrap">42k<b>1</b><b>2</b>.</span> Sign off by Friday.',
    );
    // A space before the marker goes, so the marker stays with its word.
    const spaced = renderToStaticMarkup(
      <AiPlainText
        segments={[
          { kind: 'text', text: 'final at 42k ' },
          { kind: 'cite', index: 0 },
          { kind: 'text', text: '.' },
        ]}
        renderCite={(index) => <b>{index + 1}</b>}
      />,
    );
    expect(spaced).toContain('final at <span class="whitespace-nowrap">42k<b>1</b>.</span>');
  });
});

describe('AiUnavailableState action', () => {
  it('renders the extra action after the text and the built-in actions', () => {
    const html = renderToStaticMarkup(
      <AiUnavailableState onAddKey={() => {}} action={<a data-testid="more">More</a>} />,
    );
    expect(html).toContain('data-testid="more"');
    expect(html.indexOf('Add a key')).toBeLessThan(html.indexOf('data-testid="more"'));
  });

  it('is unchanged without it', () => {
    const without = renderToStaticMarkup(<AiUnavailableState onAddKey={() => {}} />);
    expect(renderToStaticMarkup(<AiUnavailableState onAddKey={() => {}} action={null} />)).toBe(
      without,
    );
    expect(
      renderToStaticMarkup(<AiUnavailableState onAddKey={() => {}} action={undefined} />),
    ).toBe(without);
  });
});
