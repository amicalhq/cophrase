// SPDX-License-Identifier: AGPL-3.0-only

// `selection`: the composer selection (may hold quoted mail: untrusted).
import { untrustedContent } from '../../runtime/budget.ts';
import type { ContextBuilder, ContextLoader, LoadContextInput } from './builder.ts';

function loadSelection(input: LoadContextInput, builder: ContextBuilder): void {
  const selection = input.invocation.selection;
  if (!selection) return;
  // A composer selection may hold quoted mail: data, and the run counts as untrusted.
  builder.blocks.push(
    `Selected text:\n${untrustedContent(input.trust, selection, 'Selected text')}`,
  );
}

export const selectionLoader: ContextLoader<'selection'> = (_spec, input, builder) =>
  loadSelection(input, builder);
