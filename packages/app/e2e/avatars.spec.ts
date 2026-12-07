// SPDX-License-Identifier: AGPL-3.0-only

// Sender avatars: one monogram color per sender on every surface and in both modes, pictures from
// the synced avatar map, "Use initials" overrides that persist, and no avatar request at all with
// every source off. The server side (avatar map entity, image routes) is the in-page fake server.
import { FakeServer } from '@cophrase/client/testing';
import {
  avatarTone,
  defaultUserSetting,
  SETTINGS_COMMANDS,
  type UserSettingValue,
} from '@cophrase/contracts';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { mockApi } from '@cophrase/app/e2e';

// The development page uses the server a spec brings (the API is mocked) instead of its own.
test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    (window as unknown as { __cophraseFakeSignIn: boolean }).__cophraseFakeSignIn = true;
  });
});

const ROSA = { name: 'Rosa Diaz', email: 'rosa@vendor.example.test' };
const GUS = { name: 'Gus Hale', email: 'gus@example.test' };
const SHOP = { name: 'Shop News', email: 'news@shop.example.test' };
const SHA_GUS = '1'.repeat(64);
const SHA_SHOP = '2'.repeat(64);

const rows = (page: Page) => page.getByTestId('thread-row');
const reader = (page: Page) => page.getByTestId('reader');
const avatarIn = (scope: Locator) => scope.locator('[data-slot="sender-avatar"]').first();
const monogramColor = (avatar: Locator) =>
  avatar
    .locator('[data-slot="sender-avatar-monogram"]')
    .evaluate((el) => getComputedStyle(el).backgroundColor);

/** A server with three senders at the top of the inbox: a person, a Gravatar, a brand. */
function avatarServer(options: { map: boolean }) {
  const server = new FakeServer({ mail: { threads: 6, fixtures: false }, avatars: options.map });
  const box = server.mail!.mailboxes[0]!.id;
  const at = server.mail!.now + 60_000;
  server.mail!.deliver(box, { subject: 'Invoice for October', participants: [ROSA], at });
  server.mail!.deliver(box, { subject: 'Trail run on Sunday', participants: [GUS], at: at + 1 });
  server.mail!.deliver(box, {
    subject: 'Autumn sale',
    participants: [SHOP],
    lastSenderAuthenticated: true,
    at: at + 2,
  });
  server.mail!.deliver(box, {
    subject: 'Look-alike offer',
    participants: [{ name: 'Shop Deals', email: 'deals@shop.example.test' }],
    lastSenderAuthenticated: false,
    at: at + 3,
  });
  return server;
}

function seedMap(server: FakeServer) {
  server.seedAvatar({ key: ROSA.email, kind: 'person', image: 'ava_rosa' });
  server.seedAvatar({ key: GUS.email, kind: 'public', image: SHA_GUS });
  server.seedAvatar({ key: 'shop.example.test', kind: 'brand', image: SHA_SHOP });
}

async function setPrivacy(
  server: FakeServer,
  avatars: Partial<UserSettingValue<'privacy'>['avatars']>,
) {
  const before = server.requests.length;
  const base = defaultUserSetting('privacy');
  await server.externalCommand(SETTINGS_COMMANDS.update, {
    key: 'privacy',
    value: { ...base, avatars: { ...base.avatars, ...avatars } },
  });
  server.requests.splice(before);
}

/** Every request the context's pages make whose URL mentions avatars. */
function avatarRequests(context: BrowserContext): string[] {
  const seen: string[] = [];
  context.on('request', (request) => {
    // API and image requests only (the dev server's own module names mention avatars too).
    if (/\/v1\/.*avatar/i.test(request.url())) seen.push(request.url());
  });
  return seen;
}

const rowOf = (page: Page, subject: string) => rows(page).filter({ hasText: subject });

async function openThread(page: Page, subject: string) {
  await rowOf(page, subject).click();
  await expect(reader(page).getByTestId('thread-messages')).toBeVisible();
}

test.describe('sender avatars', () => {
  test('a sender’s monogram has one color in the list, reader and chips, light and dark', async ({
    context,
    page,
  }) => {
    const server = avatarServer({ map: false });
    await mockApi(context, server);
    const tone = String(avatarTone(ROSA.email));
    const colors: Record<string, string[]> = {};

    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto('/');
      const listAvatar = avatarIn(rowOf(page, 'Invoice for October'));
      await expect(listAvatar).toHaveAttribute('data-tone', tone);
      await expect(listAvatar).toHaveAttribute('data-kind', 'monogram');
      const list = await monogramColor(listAvatar);

      await openThread(page, 'Invoice for October');
      const readerAvatar = avatarIn(reader(page).getByTestId('message').last());
      await expect(readerAvatar).toHaveAttribute('data-tone', tone);
      const inReader = await monogramColor(readerAvatar);

      await page.keyboard.press('r');
      const chip = reader(page)
        .getByTestId('composer')
        .getByTestId('recipient-chip')
        .filter({ hasText: ROSA.name });
      const chipAvatar = avatarIn(chip);
      await expect(chipAvatar).toHaveAttribute('data-tone', tone);
      const inChip = await monogramColor(chipAvatar);

      expect(new Set([list, inReader, inChip]).size).toBe(1);
      colors[scheme] = [list, inReader, inChip];
      await page.keyboard.press('Escape');
    }
    // The tone has its own light and dark values.
    expect(colors.light![0]).not.toBe(colors.dark![0]);
  });

  test('pictures come from the avatar map: photos, Gravatar, and logos for verified senders', async ({
    context,
    page,
  }) => {
    const server = avatarServer({ map: true });
    seedMap(server);
    await mockApi(context, server);
    const requests = avatarRequests(context);
    await page.goto('/');

    await expect(avatarIn(rowOf(page, 'Invoice for October'))).toHaveAttribute(
      'data-kind',
      'photo',
    );
    await expect(avatarIn(rowOf(page, 'Trail run on Sunday'))).toHaveAttribute(
      'data-kind',
      'photo',
    );
    await expect(avatarIn(rowOf(page, 'Autumn sale'))).toHaveAttribute('data-kind', 'logo');
    // Same domain, not authenticated: no logo.
    await expect(avatarIn(rowOf(page, 'Look-alike offer'))).toHaveAttribute(
      'data-kind',
      'monogram',
    );
    const photo = avatarIn(rowOf(page, 'Invoice for October')).locator('img');
    await expect
      .poll(() => photo.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBeGreaterThan(0);

    await openThread(page, 'Autumn sale');
    await expect(avatarIn(reader(page).getByTestId('message').last())).toHaveAttribute(
      'data-kind',
      'logo',
    );

    expect(requests.some((url) => url.includes('/v1/mail/avatars/image/ava_rosa'))).toBe(true);
    expect(requests.some((url) => url.includes(`/v1/public/avatars/i/${SHA_GUS}`))).toBe(true);
    expect(requests.some((url) => url.includes(`/v1/public/avatars/i/${SHA_SHOP}`))).toBe(true);
    // The map answers every row: no per-address lookups.
    expect(requests.filter((url) => /\/v1\/mail\/avatars\/[^/]+@/.test(url))).toEqual([]);
  });

  test('“Use initials” for a sender and for a domain persist across a reload', async ({
    context,
    page,
  }) => {
    const server = avatarServer({ map: true });
    seedMap(server);
    await mockApi(context, server);
    await page.goto('/');

    await openThread(page, 'Invoice for October');
    const rosa = avatarIn(reader(page).getByTestId('message').last());
    await expect(rosa).toHaveAttribute('data-kind', 'photo');
    await reader(page).getByTestId('sender-avatar-menu').click();
    // A person has no domain choice.
    await expect(page.getByTestId('initials-domain')).toHaveCount(0);
    await page.getByRole('menuitemcheckbox', { name: 'Use initials for this sender' }).click();
    await expect(rosa).toHaveAttribute('data-kind', 'monogram');
    await expect
      .poll(() => server.userSetting('privacy'))
      .toMatchObject({ avatars: { initials: { senders: [ROSA.email], domains: [] } } });

    await page.getByTestId('reader-close').click();
    await openThread(page, 'Autumn sale');
    const shop = avatarIn(reader(page).getByTestId('message').last());
    await expect(shop).toHaveAttribute('data-kind', 'logo');
    await reader(page).getByTestId('sender-avatar-menu').click();
    await page.getByRole('menuitemcheckbox', { name: 'Use initials for this domain' }).click();
    await expect(shop).toHaveAttribute('data-kind', 'monogram');
    await expect
      .poll(() => server.userSetting('privacy'))
      .toMatchObject({
        avatars: { initials: { senders: [ROSA.email], domains: ['shop.example.test'] } },
      });

    await page.reload();
    await page.goto('/');
    // Gus has no override: his picture shows once the map is in, so the others are settled too.
    await expect(avatarIn(rowOf(page, 'Trail run on Sunday'))).toHaveAttribute(
      'data-kind',
      'photo',
    );
    await expect(avatarIn(rowOf(page, 'Invoice for October'))).toHaveAttribute(
      'data-kind',
      'monogram',
    );
    await expect(avatarIn(rowOf(page, 'Autumn sale'))).toHaveAttribute('data-kind', 'monogram');
    await openThread(page, 'Invoice for October');
    await expect(avatarIn(reader(page).getByTestId('message').last())).toHaveAttribute(
      'data-kind',
      'monogram',
    );
    // The menu shows the choice checked, and unchecking brings the picture back.
    await reader(page).getByTestId('sender-avatar-menu').click();
    const choice = page.getByRole('menuitemcheckbox', { name: 'Use initials for this sender' });
    await expect(choice).toHaveAttribute('aria-checked', 'true');
    await choice.click();
    await expect(avatarIn(reader(page).getByTestId('message').last())).toHaveAttribute(
      'data-kind',
      'photo',
    );
  });

  test('with every source off the app makes no avatar request', async ({ context, page }) => {
    const server = avatarServer({ map: true });
    seedMap(server);
    await mockApi(context, server);
    await setPrivacy(server, { accountPhotos: false, gravatar: false, companyLogos: false });
    const requests = avatarRequests(context);

    await page.goto('/');
    await expect(avatarIn(rowOf(page, 'Invoice for October'))).toHaveAttribute(
      'data-kind',
      'monogram',
    );
    await expect(avatarIn(rowOf(page, 'Autumn sale'))).toHaveAttribute('data-kind', 'monogram');
    await openThread(page, 'Invoice for October');
    await page.keyboard.press('r');
    await expect(reader(page).getByTestId('composer')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.goto('/settings/privacy');
    await expect(page.getByRole('switch', { name: 'Gravatar' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    await page.goto('/');
    await expect(rows(page).first()).toBeVisible();
    // Long enough for a map started after first paint to have asked.
    await page.waitForTimeout(500);
    expect(requests).toEqual([]);
    expect(server.requests.filter((request) => /avatar/i.test(request.path))).toEqual([]);
  });

  test('a source switched off hides only its own pictures', async ({ context, page }) => {
    const server = avatarServer({ map: true });
    seedMap(server);
    await mockApi(context, server);
    await setPrivacy(server, { gravatar: false });
    await page.goto('/');
    await expect(avatarIn(rowOf(page, 'Invoice for October'))).toHaveAttribute(
      'data-kind',
      'photo',
    );
    await expect(avatarIn(rowOf(page, 'Autumn sale'))).toHaveAttribute('data-kind', 'logo');
    await expect(avatarIn(rowOf(page, 'Trail run on Sunday'))).toHaveAttribute(
      'data-kind',
      'monogram',
    );
  });
});
