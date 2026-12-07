// SPDX-License-Identifier: AGPL-3.0-only

import { clsx, type ClassValue } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

/**
 * tailwind-merge that knows our own theme scales (globals.css), so `text-ui` stays a font size
 * next to a text color and `shadow-popover` replaces other shadows.
 */
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ['micro', '2xs', 'ui'],
      shadow: ['popover', 'dialog'],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
