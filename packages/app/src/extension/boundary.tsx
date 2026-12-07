// SPDX-License-Identifier: AGPL-3.0-only

// Error boundaries around extension code (extension/types.ts). A failing extension is left out of
// the place it failed in, and logged once; the rest of the app keeps working. Without extensions
// none of these boundaries is rendered.
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { logExtensionFailure } from './install.ts';

interface BoundaryProps {
  /** The extension's id, for the log. */
  id: string;
  /** Where it renders, for the log (a region's name, `gate`, `contentGate`). */
  place: string;
  children: ReactNode;
}

/**
 * Renders nothing in place of an extension's component that throws. It does not reset: once
 * failed, it renders nothing until it unmounts.
 */
export class ExtensionBoundary extends Component<BoundaryProps, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, _info: ErrorInfo): void {
    logExtensionFailure(this.props.id, this.props.place, error);
  }

  override render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

// Errors thrown by what a gate wraps (the frame, its pages) are not the gate's: they pass the
// gate's boundary on their way to the app's own error screens. Marked as they leave the
// children, so the gate's boundary can tell them apart.
const passingObjects = new WeakSet<object>();
const passingValues = new Set<unknown>();

function markPassing(error: unknown): void {
  if (typeof error === 'object' && error !== null) passingObjects.add(error);
  else passingValues.add(error);
}

function isPassing(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    ? passingObjects.has(error)
    : passingValues.has(error);
}

/** Marks errors of a gate's children and throws them on. */
export class GateChildren extends Component<
  { children: ReactNode },
  { error: { value: unknown } | null }
> {
  override state: { error: { value: unknown } | null } = { error: null };

  static getDerivedStateFromError(error: unknown): { error: { value: unknown } } {
    return { error: { value: error } };
  }

  override render(): ReactNode {
    if (this.state.error) {
      markPassing(this.state.error.value);
      throw this.state.error.value;
    }
    return this.props.children;
  }
}

type GateState = { failed: boolean; passing: { value: unknown } | null };

/**
 * Around one extension's gate. A gate that throws renders nothing in place of what it wraps
 * (a failed gate never opens) and is logged once. Errors of the gate's children are
 * thrown on unchanged, to the boundaries above.
 */
export class GateBoundary extends Component<BoundaryProps, GateState> {
  override state: GateState = { failed: false, passing: null };

  static getDerivedStateFromError(error: unknown): Partial<GateState> {
    return isPassing(error) ? { passing: { value: error } } : { failed: true };
  }

  override componentDidCatch(error: unknown, _info: ErrorInfo): void {
    if (!isPassing(error)) logExtensionFailure(this.props.id, this.props.place, error);
  }

  override render(): ReactNode {
    if (this.state.passing) throw this.state.passing.value;
    return this.state.failed ? null : this.props.children;
  }
}
