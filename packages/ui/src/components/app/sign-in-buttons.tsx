// SPDX-License-Identifier: AGPL-3.0-only

// Sign-in buttons for linking a mail account, and the provider logos they show. These are the
// only place provider brand logos appear: in lists the app uses the neutral `ProviderIcon`. The
// logos follow the providers' sign-in branding guidelines (official colors, unaltered shapes, the
// mark left of the label).
import { IconMail } from '@tabler/icons-react';
import type * as React from 'react';
import { cn } from '../../lib/utils.ts';

/** The multicolor Google "G", as on Google's own sign-in buttons. */
export function GoogleLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" aria-hidden className={cn('size-4.5 shrink-0', className)}>
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  );
}

/** The four-square Microsoft logo, as on Microsoft's own sign-in buttons. */
export function MicrosoftLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 21 21" aria-hidden className={cn('size-4.5 shrink-0', className)}>
      <rect x="1" y="1" width="9" height="9" fill="#F25022" />
      <rect x="11" y="1" width="9" height="9" fill="#7FBA00" />
      <rect x="1" y="11" width="9" height="9" fill="#00A4EF" />
      <rect x="11" y="11" width="9" height="9" fill="#FFB900" />
    </svg>
  );
}

/** The Apple logo, filled with the text color (white on the black button, black on white). */
export function AppleLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className={cn('size-4.5 shrink-0', className)}>
      <path
        fill="currentColor"
        d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701"
      />
    </svg>
  );
}

export type SignInProvider = 'gmail' | 'microsoft' | 'icloud' | 'imap';

/**
 * The provider's brand logo, for a button that opens that provider's sign-in (Reconnect, Allow
 * changes, Connect calendar). iCloud Mail gets the Apple logo; IMAP has no brand, so it gets the
 * mail glyph.
 */
export function ProviderLogo({
  provider,
  className,
}: {
  provider: SignInProvider;
  className?: string;
}) {
  if (provider === 'gmail') return <GoogleLogo className={className} />;
  if (provider === 'microsoft') return <MicrosoftLogo className={className} />;
  if (provider === 'icloud') return <AppleLogo className={className} />;
  return (
    <IconMail
      aria-hidden
      stroke={1.75}
      className={cn('size-4.5 shrink-0 text-fg-secondary', className)}
    />
  );
}

export interface SignInButtonProps extends Omit<React.ComponentProps<'button'>, 'type'> {
  provider: SignInProvider;
  /** `sm` for empty states and narrow panels; the default is for setup and dialogs. */
  size?: 'default' | 'sm';
}

/**
 * A full-width sign-in button: the provider's mark at the start, the label centered. Stack
 * several in a `grid gap-2`.
 */
export function SignInButton({
  provider,
  size = 'default',
  className,
  children,
  ...props
}: SignInButtonProps) {
  const small = size === 'sm';
  return (
    <button
      type="button"
      data-slot="sign-in-button"
      data-provider={provider}
      className={cn(
        'relative flex w-full items-center justify-center bg-panel font-medium text-fg ring-1 ring-border-strong transition-colors duration-(--cp-duration-fast) outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring active:bg-selected disabled:pointer-events-none disabled:opacity-50 dark:bg-hover dark:hover:bg-selected',
        small ? 'h-8 rounded-md px-9 text-ui' : 'h-10 rounded-lg px-10 text-sm',
        className,
      )}
      {...props}
    >
      <span className={cn('absolute flex items-center', small ? 'start-2.5' : 'start-3.5')}>
        <ProviderLogo provider={provider} className={small ? 'size-4' : undefined} />
      </span>
      <span className="truncate">{children}</span>
    </button>
  );
}
