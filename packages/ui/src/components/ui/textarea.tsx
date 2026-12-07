// SPDX-License-Identifier: AGPL-3.0-only

import * as React from 'react';
import { cn } from '../../lib/utils.ts';

function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        'flex field-sizing-content min-h-16 w-full rounded-md border border-border-strong bg-panel px-2.5 py-2 text-base text-fg transition-[color,border-color,box-shadow] outline-none placeholder:text-fg-tertiary hover:border-input focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/15 disabled:cursor-not-allowed disabled:bg-hover disabled:opacity-60 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/15 md:text-sm dark:border-border-strong/80 dark:bg-hover dark:focus-visible:ring-ring/25 dark:aria-invalid:border-destructive/60 dark:aria-invalid:ring-destructive/25',
        className,
      )}
      {...props}
    />
  );
}

export { Textarea };
