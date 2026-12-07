// SPDX-License-Identifier: AGPL-3.0-only

// A sender's avatar, always a circle: a person's photo or a company logo, cropped round to fill it,
// or a monogram on the sender's own tone. The monogram draws at once; a picture replaces it when
// it has loaded, in the same box, so nothing moves. The monogram is hidden then, not just covered:
// logos are often transparent (a favicon, a BIMI wordmark), and the initials would show through.
// Logos sit on a white plate, as mail clients draw brand marks, so a dark mark stays legible in
// dark mode. A picture this page has already shown appears
// on the first frame (no fade), so rows scrolled back into view don't flash their initials.
import { avatarInitials, avatarTone } from '@cophrase/contracts';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';

/** Tailwind classes per tone (literal strings, so Tailwind sees them); index 0 is tone 1. */
const TONE_CLASSES = [
  'bg-avatar-1 text-avatar-1-text',
  'bg-avatar-2 text-avatar-2-text',
  'bg-avatar-3 text-avatar-3-text',
  'bg-avatar-4 text-avatar-4-text',
  'bg-avatar-5 text-avatar-5-text',
  'bg-avatar-6 text-avatar-6-text',
  'bg-avatar-7 text-avatar-7-text',
  'bg-avatar-8 text-avatar-8-text',
  'bg-avatar-9 text-avatar-9-text',
  'bg-avatar-10 text-avatar-10-text',
  'bg-avatar-11 text-avatar-11-text',
  'bg-avatar-12 text-avatar-12-text',
] as const;

/** Monogram classes for a tone (1…12). */
export function avatarToneClasses(tone: number): string {
  return TONE_CLASSES[(tone - 1 + TONE_CLASSES.length) % TONE_CLASSES.length]!;
}

export type SenderAvatarSize = 16 | 20 | 28 | 32;

const SIZE: Record<SenderAvatarSize, { box: string; text: string; ringInset: string }> = {
  16: { box: 'size-4', text: 'text-[7px] font-semibold', ringInset: 'inset-[2px]' },
  20: { box: 'size-5', text: 'text-micro font-semibold', ringInset: 'inset-[2.5px]' },
  28: { box: 'size-7', text: 'text-[11px] font-semibold', ringInset: 'inset-[3px]' },
  32: { box: 'size-8', text: 'text-xs font-semibold', ringInset: 'inset-[3.5px]' },
};

/** A picture to show over the monogram. */
export type SenderAvatarImage =
  /** A person's photo: round, cropped to fill. */
  | { kind: 'photo'; src: string }
  /** A company logo: cropped round to fill the circle, on a white plate. */
  | { kind: 'logo'; src: string };

export interface SenderAvatarProps extends Omit<React.ComponentProps<'span'>, 'children'> {
  /** The sender's address: picks the tone and, without a name, the initials. */
  email: string;
  name?: string | null | undefined;
  /** List rows 20, reader and Today 28, composer chips 16. */
  size?: SenderAvatarSize;
  /** Null or absent: the monogram. */
  image?: SenderAvatarImage | null | undefined;
  /** The picture failed to load (the monogram stays). */
  onImageError?: (() => void) | undefined;
  /**
   * A ring in the mailbox's color around the avatar (unified views with several mailboxes);
   * `color: null` draws a neutral ring. The avatar shrinks inside the box to make room, so the
   * box and the row keep their size.
   */
  ring?: { color: string | null } | undefined;
  /** Classes for the picture inside the ring (to hide it while the ring stays). */
  contentClassName?: string | undefined;
}

// Pictures this page has loaded or failed to load, so a remounted avatar knows at once.
const loadedImages = new Set<string>();
const failedImages = new Set<string>();

type ImageStatus = 'loading' | 'loaded' | 'failed';

function initialStatus(src: string | undefined): ImageStatus {
  if (!src) return 'failed';
  if (loadedImages.has(src)) return 'loaded';
  if (failedImages.has(src)) return 'failed';
  return 'loading';
}

/** Sender avatar: monogram first, then the photo or logo when it has loaded. */
export function SenderAvatar({
  email,
  name,
  size = 20,
  image,
  onImageError,
  ring,
  contentClassName,
  className,
  ...props
}: SenderAvatarProps) {
  const src = image?.src;
  const [state, setState] = React.useState<{ src: string | undefined; status: ImageStatus }>(
    () => ({ src, status: initialStatus(src) }),
  );
  const status = state.src === src ? state.status : initialStatus(src);
  const settle = (next: ImageStatus) => {
    if (!src) return;
    (next === 'loaded' ? loadedImages : failedImages).add(src);
    setState({ src, status: next });
    if (next === 'failed') onImageError?.();
  };
  // An image the browser had cached can finish before React attaches `onLoad`.
  const imgRef = (img: HTMLImageElement | null) => {
    if (img && status === 'loading' && img.complete && img.naturalWidth > 0) settle('loaded');
  };

  const dims = SIZE[size];
  const tone = avatarTone(email || name || '');
  const shown = image && status === 'loaded' ? image.kind : 'monogram';
  return (
    <span
      data-slot="sender-avatar"
      data-kind={shown}
      data-tone={tone}
      aria-hidden
      className={cn('relative inline-flex shrink-0 select-none', dims.box, className)}
      {...props}
    >
      {ring ? (
        <span
          data-slot="sender-avatar-ring"
          className={cn(
            'absolute inset-0 rounded-full border-[1.5px]',
            !ring.color && 'border-fg-faint',
          )}
          style={ring.color ? { borderColor: ring.color } : undefined}
        />
      ) : null}
      <span className={cn('absolute', ring ? dims.ringInset : 'inset-0', contentClassName)}>
        <span
          data-slot="sender-avatar-monogram"
          className={cn(
            'absolute inset-0 flex items-center justify-center rounded-full leading-none',
            dims.text,
            avatarToneClasses(tone),
            shown !== 'monogram' && 'invisible',
          )}
        >
          {avatarInitials(name, email)}
        </span>
        {image && status !== 'failed' ? (
          <span
            className={cn(
              'absolute inset-0 flex overflow-hidden rounded-full after:absolute after:inset-0 after:rounded-full after:border after:border-fg/8',
              image.kind === 'logo' && 'bg-white',
              status === 'loaded' ? 'visible' : 'invisible',
            )}
          >
            <img
              key={image.src}
              ref={imgRef}
              src={image.src}
              alt=""
              draggable={false}
              decoding="async"
              referrerPolicy="no-referrer"
              onLoad={() => settle('loaded')}
              onError={() => settle('failed')}
              className="size-full object-cover"
            />
          </span>
        ) : null}
      </span>
    </span>
  );
}
