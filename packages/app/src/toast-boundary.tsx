// SPDX-License-Identifier: AGPL-3.0-only

import { Component, type ReactNode } from 'react';

/** A toast that fails to render takes down only the toasts, never the app. */
export class ToastBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: unknown): void {
    console.error('Toasts failed to render', error);
  }

  override render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}
