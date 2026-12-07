// SPDX-License-Identifier: AGPL-3.0-only

import { FakeServer } from '@cophrase/client/testing';
import { expect, test, type Page } from '@playwright/test';
import { mockApi } from '@cophrase/app/e2e';

// The development page uses the server a spec brings (the API is mocked) instead of its own.
test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    (window as unknown as { __cophraseFakeSignIn: boolean }).__cophraseFakeSignIn = true;
  });
});

const rows = (page: Page) => page.getByTestId('thread-row');

async function pick(page: Page, field: string, option: string) {
  await page.getByTestId('filter-add').click();
  await page.getByTestId(`filter-field-${field}`).click();
  await page.getByTestId(`filter-option-${field}`).filter({ hasText: option }).click();
}

test.describe('filter bar', () => {
  test('filters the inbox by account, status and label, shown as chips', async ({
    context,
    page,
  }) => {
    // Recent mail, few enough threads that one results page holds every match.
    const server = new FakeServer({ mail: { threads: 40, now: Date.now(), fixtures: false } });
    await mockApi(context, server);
    const mail = server.mail!;
    const work = mail.mailboxes.find((m) => m.address === 'sam@northwind.example')!;
    const inbox = mail.view('inbox');

    await page.goto('/');
    await expect(rows(page)).toHaveCount(inbox.length);
    await expect(page.getByTestId('filter-chips')).toHaveCount(0);

    await pick(page, 'read', 'Unread');
    await expect(page).toHaveURL(/read=unread/);
    await expect(page.getByTestId('filter-chip-read')).toContainText('Status');
    await expect(page.getByTestId('filter-chip-read')).toContainText('Unread');
    const unread = inbox.filter((t) => t.unreadCount > 0);
    await expect(rows(page)).toHaveCount(unread.length);
    await expect(rows(page).and(page.locator(':not([data-unread])'))).toHaveCount(0);

    await pick(page, 'account', 'Work');
    await expect(page.getByTestId('filter-chip-account')).toContainText('Work');
    await expect(rows(page)).toHaveCount(unread.filter((t) => t.mailboxId === work.id).length);

    // The label with the most Work inbox threads, so the list isn't empty.
    const labels = mail.labels.filter((l) => l.mailboxId === work.id && l.type === 'user');
    const inWork = inbox.filter((t) => t.mailboxId === work.id);
    const label = labels
      .map((l) => ({ l, n: inWork.filter((t) => t.labelIds.includes(l.id)).length }))
      .toSorted((a, b) => b.n - a.n)[0]!.l;
    await page.getByTestId('filter-remove-read').click();
    await expect(page.getByTestId('filter-chip-read')).toHaveCount(0);
    await pick(page, 'label', label.name);
    await expect(page.getByTestId('filter-chip-label')).toContainText(label.name);
    // Work's own list: only its labels of that name count.
    const labelled = inWork.filter((t) => t.labelIds.includes(label.id));
    expect(labelled.length).toBeGreaterThan(0);
    await expect(rows(page)).toHaveCount(labelled.length);

    // Opening a row keeps the filters; the reader closes back to the filtered list.
    await rows(page).first().click();
    await expect(page).toHaveURL(/thread=thr_/);
    await expect(page).toHaveURL(new RegExp(`label=${encodeURIComponent(label.name)}`));
    await page.keyboard.press('Escape');
    await expect(rows(page)).toHaveCount(labelled.length);

    await page.getByTestId('filter-clear').click();
    await expect(page.getByTestId('filter-chips')).toHaveCount(0);
    await expect(rows(page)).toHaveCount(inbox.length);
  });

  test('triage works in a filtered list, and the count follows', async ({ context, page }) => {
    const server = new FakeServer({ mail: { threads: 40, now: Date.now(), fixtures: false } });
    await mockApi(context, server);
    const unread = server.mail!.view('inbox').filter((t) => t.unreadCount > 0);
    await page.goto('/?read=unread');
    await expect(rows(page)).toHaveCount(unread.length);
    // A counted list: the header shows the filtered unread count.
    await expect(page.getByTestId('list-count')).toHaveAttribute(
      'data-total',
      String(unread.length),
    );
    await page.keyboard.press('j');
    await page.keyboard.press('e');
    await expect(rows(page)).toHaveCount(unread.length - 1);
    await expect(page.locator(`[data-thread="${unread[0]!.id}"]`)).toHaveCount(0);
    // Marking read takes a thread out of "Status is Unread" too.
    await page.keyboard.press('j');
    await page.keyboard.press('Shift+I');
    await expect(rows(page)).toHaveCount(unread.length - 2);
  });

  test('a value can be changed from its chip, and the URL restores the filters', async ({
    context,
    page,
  }) => {
    const server = new FakeServer({ mail: { threads: 40, now: Date.now(), fixtures: false } });
    await mockApi(context, server);
    const sent = server.mail!.view('sent');

    await page.goto('/mail/sent?read=read');
    await expect(page.getByTestId('filter-chip-read')).toContainText('Read');
    await expect(rows(page)).toHaveCount(sent.filter((t) => t.unreadCount === 0).length);

    await page.getByRole('button', { name: 'Status: Read. Change' }).click();
    await page.getByTestId('filter-option-read').filter({ hasText: 'Unread' }).click();
    await expect(page).toHaveURL(/read=unread/);
    await expect(page.getByTestId('filter-chip-read')).toContainText('Unread');
  });

  test('no match shows a designed empty state that clears the filters', async ({
    context,
    page,
  }) => {
    // Every thread is years old, so nothing is from today.
    const server = new FakeServer({
      mail: { threads: 12, now: Date.parse('2024-03-01T12:00:00Z'), fixtures: false },
    });
    await mockApi(context, server);

    await page.goto('/?since=today');
    await expect(page.getByTestId('filter-chip-date')).toContainText('Today');
    await expect(page.getByTestId('filter-empty')).toContainText('Nothing matches these filters');
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(page.getByTestId('filter-chips')).toHaveCount(0);
    await expect(rows(page)).toHaveCount(server.mail!.view('inbox').length);
  });
});
