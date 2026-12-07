// SPDX-License-Identifier: AGPL-3.0-only

// What extensions add to a composer, turned into the composer's decisions: which button takes the
// place of Send, whether Send may run, and the options the send command carries. Pure, so each
// decision is testable without rendering a composer.
import type { ComposerAdditions } from '../extension/types.ts';
import type { SendOptions } from './store.ts';

/** The button in Send's place. */
export type PrimaryButton =
  /** An extension's action: the button runs it; `secondary` is a quieter button after it. */
  | {
      kind: 'action';
      label: string;
      disabled: boolean;
      run: () => Promise<void>;
      secondary?: { label: string; run: () => Promise<void> };
    }
  /** Send, under `label`. */
  | { kind: 'send'; label: string; disabled: boolean };

/**
 * An extension's `primaryAction`, else plain Send. `readOnly` disables whatever button shows
 * (not the secondary one).
 */
export function primaryButton(input: {
  action: ComposerAdditions['primaryAction'];
  readOnly: boolean;
}): PrimaryButton {
  const { action, readOnly } = input;
  if (action?.run)
    return {
      kind: 'action',
      label: action.label,
      disabled: readOnly || action.disabled === true,
      run: action.run,
      ...(action.secondary ? { secondary: action.secondary } : {}),
    };
  if (action)
    return { kind: 'send', label: action.label, disabled: readOnly || action.disabled === true };
  return { kind: 'send', label: 'Send', disabled: readOnly };
}

/** Whether Send (the button or its shortcut) may send now. */
export function sendAllowed(button: PrimaryButton): boolean {
  return button.kind === 'send' && !button.disabled;
}

/**
 * The extensions' options for one send, as a part of `SendOptions`. Empty when no extension
 * adds one, so the send command is then exactly what it is without extensions.
 */
export function extensionSendOptions(
  additions: ComposerAdditions,
  confirmed: boolean,
): Pick<SendOptions, 'options'> {
  const options = additions.sendOptions?.(confirmed);
  return options && Object.keys(options).length > 0 ? { options } : {};
}
