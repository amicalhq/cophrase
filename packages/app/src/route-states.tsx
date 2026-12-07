// SPDX-License-Identifier: AGPL-3.0-only

// Designed screens for a route that failed to render or doesn't exist, inside the app frame.
// Nothing technical is shown: the reason comes from the error message table; the error itself
// goes to the console for developers.
import { buttonVariants, ErrorState, Notice } from '@cophrase/ui';
import { IconMapOff } from '@tabler/icons-react';
import { Link, useRouter, type ErrorComponentProps } from '@tanstack/react-router';
import { useEffect } from 'react';
import { userMessage } from './errors.ts';

export function RouteError({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  useEffect(() => console.error('A screen failed to render', error), [error]);
  return (
    <div className="flex min-h-full flex-col">
      <ErrorState
        data-testid="route-error"
        title="This screen couldn’t open"
        message={userMessage(error)}
        onRetry={() => {
          reset();
          void router.invalidate();
        }}
        actions={
          <Link to="/" className={buttonVariants({ variant: 'ghost', size: 'sm' })}>
            Go to Inbox
          </Link>
        }
      />
    </div>
  );
}

export function RouteNotFound() {
  return (
    <div className="flex min-h-full flex-col">
      <Notice
        data-testid="route-not-found"
        icon={<IconMapOff stroke={1.5} />}
        title="There’s nothing here"
      >
        <p>This link doesn’t lead to a screen in the app.</p>
        <Link
          to="/"
          className={buttonVariants({ variant: 'outline', size: 'sm', className: 'mt-3' })}
        >
          Go to Inbox
        </Link>
      </Notice>
    </div>
  );
}
