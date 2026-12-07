// SPDX-License-Identifier: AGPL-3.0-only

import { cn } from '../../lib/utils.ts';

function Skeleton({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="skeleton"
      className={cn('animate-pulse rounded-sm bg-selected', className)}
      {...props}
    />
  );
}

export { Skeleton };
