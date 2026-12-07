// SPDX-License-Identifier: AGPL-3.0-only

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { initials } from './components/app/app-shell.tsx';
import { ListRow } from './components/app/list-row.tsx';

describe('ListRow', () => {
  it('renders primary, subject, preview and time with list semantics', () => {
    const html = renderToStaticMarkup(
      <ListRow
        primary="Ada Park"
        subject="Plan"
        preview="Draft attached"
        time="9:41"
        timeISO="2026-01-01T09:41:00Z"
        unread
        onOpen={() => {}}
        openLabel="Open Plan"
      />,
    );
    expect(html).toContain('role="listitem"');
    expect(html).toContain('data-unread="true"');
    expect(html).toContain('aria-label="Open Plan"');
    expect(html).toContain('dateTime="2026-01-01T09:41:00Z"');
    expect(html).toContain('Draft attached');
  });

  it('names the open button by primary and subject when no label is given', () => {
    const html = renderToStaticMarkup(<ListRow primary="Ada" subject="Plan" onOpen={() => {}} />);
    const labelledBy = /aria-labelledby="([^"]+)"/.exec(html)?.[1] ?? '';
    const ids = labelledBy.split(' ');
    expect(ids).toHaveLength(2);
    for (const id of ids) expect(html).toContain(`id="${id}"`);
    expect(html).not.toContain('aria-label=');
  });

  it('reads the label suffix after the primary and subject', () => {
    const html = renderToStaticMarkup(
      <ListRow primary="Ada" subject="Plan" labelSuffix="Work" onOpen={() => {}} />,
    );
    const ids = (/aria-labelledby="([^"]+)"/.exec(html)?.[1] ?? '').split(' ');
    expect(ids).toHaveLength(3);
    expect(html).toMatch(new RegExp(`id="${ids[2]}"[^>]*>Work<`));
  });

  it('sizes the primary column by primaryWidth', () => {
    // A fixed width (not a share of the row) so subjects line up whatever the row's markers.
    expect(renderToStaticMarkup(<ListRow primary="A" />)).toContain('sm:w-44');
    const auto = renderToStaticMarkup(<ListRow primary="A" primaryWidth="auto" />);
    expect(auto).toContain('max-w-44');
    expect(auto).not.toContain('sm:w-44');
  });

  it('keeps room for hover actions so they never cover the preview', () => {
    const markup = renderToStaticMarkup(
      <ListRow primary="A" time="Nov 3" actions={<button type="button">Done</button>} />,
    );
    expect(markup).toContain('min-w-row-actions');
    expect(renderToStaticMarkup(<ListRow primary="A" time="Nov 3" />)).not.toContain(
      'min-w-row-actions',
    );
  });

  it('stacks into two lines for narrow lists', () => {
    const markup = renderToStaticMarkup(<ListRow primary="A" subject="S" layout="stacked" />);
    expect(markup).toContain('data-layout="stacked"');
    expect(markup).toContain('h-row-stacked');
  });

  it('is static without onOpen', () => {
    expect(renderToStaticMarkup(<ListRow primary="A" />)).not.toContain('<button');
  });
});

describe('helpers', () => {
  it('derives initials', () => {
    expect(initials('Ada Park')).toBe('AP');
    expect(initials('northwind')).toBe('NO');
    expect(initials('  ')).toBe('?');
  });
});
