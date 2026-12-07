// SPDX-License-Identifier: AGPL-3.0-only

import { ACTION_GROUPS, ACTION_INFO, PRESET_LABELS } from '@cophrase/client';
import { SHORTCUT_ACTION_IDS } from '@cophrase/contracts';
import { buttonVariants, ShortcutSheet, type ShortcutSheetGroup } from '@cophrase/ui';
import { Link } from '@tanstack/react-router';
import { useMemo } from 'react';
import { display, useShortcutSettings } from './engine.ts';

/** The `?` sheet, generated from the bindings in effect (preset plus the user's changes). */
export function CheatSheet({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { value, resolved } = useShortcutSettings();
  const groups = useMemo(
    (): ShortcutSheetGroup[] =>
      ACTION_GROUPS.map((title) => ({
        title,
        entries: SHORTCUT_ACTION_IDS.filter(
          (id) => ACTION_INFO[id].group === title && resolved.bindings[id].length > 0,
        ).map((id) => ({
          id,
          label: ACTION_INFO[id].title,
          shortcuts: resolved.bindings[id].map(display),
        })),
      })).filter((group) => group.entries.length > 0),
    [resolved],
  );
  const changed = resolved.overridden.size;
  return (
    <ShortcutSheet
      open={open}
      onOpenChange={onOpenChange}
      groups={groups}
      description={
        <>
          {PRESET_LABELS[value.preset]} preset
          {changed > 0 ? `, ${changed} changed` : ''}. Shortcuts don’t fire while you type.
        </>
      }
      footer={
        <Link
          to="/settings/shortcuts"
          onClick={() => onOpenChange(false)}
          className={buttonVariants({ variant: 'outline', size: 'sm' })}
        >
          Customize shortcuts
        </Link>
      }
    />
  );
}
