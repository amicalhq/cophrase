// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment jsdom
import { AVATAR_TONE_COUNT, avatarTone } from '@cophrase/contracts';
import { AVATAR_TONES } from '@cophrase/theme';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SenderAvatar } from './sender-avatar.tsx';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const avatar = () => container.querySelector<HTMLElement>('[data-slot="sender-avatar"]')!;
const monogram = () => container.querySelector('[data-slot="sender-avatar-monogram"]')!;

describe('SenderAvatar', () => {
  it('has as many tones as the shared rule picks from', () => {
    expect(AVATAR_TONES).toBe(AVATAR_TONE_COUNT);
  });

  it('draws the monogram on the sender’s tone', () => {
    act(() => root.render(<SenderAvatar email="Ana.Lopez@Example.test" name="Ana López" />));
    const tone = avatarTone('ana.lopez@example.test');
    expect(avatar().dataset.kind).toBe('monogram');
    expect(avatar().dataset.tone).toBe(String(tone));
    expect(monogram().textContent).toBe('AL');
    expect(monogram().className).toContain(`bg-avatar-${tone} `);
    expect(monogram().className).toContain(`text-avatar-${tone}-text`);
    expect(avatar().className).toContain('size-5');
  });

  it('keeps the monogram until the photo loads, then shows the photo in the same box', () => {
    act(() =>
      root.render(
        <SenderAvatar
          email="sam@example.test"
          size={28}
          image={{ kind: 'photo', src: 'https://images.example.test/sam.png' }}
        />,
      ),
    );
    const img = container.querySelector('img')!;
    expect(avatar().dataset.kind).toBe('monogram');
    expect(img.parentElement!.className).toContain('invisible');
    act(() => {
      img.dispatchEvent(new Event('load'));
    });
    expect(avatar().dataset.kind).toBe('photo');
    expect(img.parentElement!.className).toContain('rounded-full');
    expect(avatar().className).toContain('size-7');
    // Hidden, not just covered: a transparent picture would show the initials through it.
    expect(monogram().className).toContain('invisible');
  });

  it('shows a picture this page already loaded on the first frame', () => {
    const src = 'https://images.example.test/again.png';
    act(() => root.render(<SenderAvatar email="a@example.test" image={{ kind: 'photo', src }} />));
    act(() => {
      container.querySelector('img')!.dispatchEvent(new Event('load'));
    });
    act(() => root.render(<span />));
    act(() => root.render(<SenderAvatar email="a@example.test" image={{ kind: 'photo', src }} />));
    expect(avatar().dataset.kind).toBe('photo');
  });

  it('draws a logo round, cropped to fill, on a white plate', () => {
    act(() =>
      root.render(
        <SenderAvatar
          email="news@shop.example.test"
          image={{ kind: 'logo', src: 'https://images.example.test/logo.png' }}
        />,
      ),
    );
    const img = container.querySelector('img')!;
    act(() => {
      img.dispatchEvent(new Event('load'));
    });
    expect(avatar().dataset.kind).toBe('logo');
    expect(img.parentElement!.className).toContain('rounded-full');
    expect(img.parentElement!.className).not.toContain('bg-avatar-plate');
    expect(img.parentElement!.className).toContain('bg-white');
    expect(monogram().className).toContain('invisible');
    expect(img.className).toContain('object-cover');
  });

  it('falls back to the monogram when the picture fails', () => {
    act(() =>
      root.render(
        <SenderAvatar
          email="b@example.test"
          image={{ kind: 'photo', src: 'https://images.example.test/missing.png' }}
        />,
      ),
    );
    act(() => {
      container.querySelector('img')!.dispatchEvent(new Event('error'));
    });
    expect(avatar().dataset.kind).toBe('monogram');
    expect(container.querySelector('img')).toBeNull();
    expect(monogram().className).not.toContain('invisible');
  });
  it('rings the avatar in the mailbox color, round for a logo as for anything else', () => {
    act(() =>
      root.render(
        <SenderAvatar
          email="c@example.test"
          size={28}
          ring={{ color: 'rgb(255, 0, 0)' }}
          image={{ kind: 'logo', src: 'https://images.example.test/ring-logo.png' }}
        />,
      ),
    );
    const ring = container.querySelector<HTMLElement>('[data-slot=sender-avatar-ring]')!;
    expect(ring.style.borderColor).toBe('rgb(255, 0, 0)');
    expect(ring.className).toContain('rounded-full');
    const monogram = container.querySelector('[data-slot=sender-avatar-monogram]')!;
    expect(monogram.parentElement!.className).toContain('inset-[3px]');
  });

  it('draws a neutral ring for a mailbox without a color, and none without a ring', () => {
    act(() => root.render(<SenderAvatar email="d@example.test" ring={{ color: null }} />));
    const ring = container.querySelector<HTMLElement>('[data-slot=sender-avatar-ring]')!;
    expect(ring.className).toContain('border-fg-faint');
    expect(ring.className).toContain('rounded-full');
    act(() => root.render(<SenderAvatar email="d@example.test" />));
    expect(container.querySelector('[data-slot=sender-avatar-ring]')).toBeNull();
  });
});
