// SPDX-License-Identifier: AGPL-3.0-only

// The Inbox with nothing in it: a calm moment made of type and the brand mark.
import { BRAND_MARK_URL } from '@cophrase/ui';
import { useMemo } from 'react';

export function InboxZero() {
  const today = useMemo(
    () =>
      new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' }),
    [],
  );
  return (
    <div
      data-testid="list-empty"
      data-state="inbox-zero"
      className="flex flex-1 flex-col items-center justify-center px-6 pb-16 text-center"
    >
      <img
        src={BRAND_MARK_URL}
        alt=""
        draggable={false}
        className="mb-6 size-10 opacity-80 duration-(--cp-duration-slow) animate-in fade-in-0 zoom-in-95"
      />
      <h2 className="text-2xl font-semibold tracking-tight text-fg">Inbox zero</h2>
      <p className="mt-2 text-sm text-fg-tertiary">Nothing new. Enjoy the quiet.</p>
      <p className="mt-8 text-xs tracking-wide text-fg-faint uppercase">{today}</p>
    </div>
  );
}
