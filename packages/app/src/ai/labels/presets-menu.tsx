// SPDX-License-Identifier: AGPL-3.0-only

// Label presets near the inbox toolbar: one step makes an AI label and its sidebar view. The
// toast then offers to open the label to review it.
import { MAIL_COMMANDS, type LabelPreset } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
  toast,
} from '@cophrase/ui';
import { IconTag } from '@tabler/icons-react';
import { useNavigate } from '@tanstack/react-router';
import { describeAiError, runAiCommand } from '../settings/api.ts';
import { useAiAvailable } from '../settings/data.ts';
import { presetTitle, useLabelPresets } from './page.tsx';
import { showLabelInSidebar } from './sidebar-view.ts';
import { asLink, useSettingsTarget } from '../../workspace/settings-links.ts';

function PresetsMenu() {
  const labelsSettings = useSettingsTarget('labels');
  const navigate = useNavigate();
  const presets = useLabelPresets();
  if (!presets.data || presets.data.length === 0) return null;

  const add = async (preset: LabelPreset) => {
    const id = newId('lbl');
    try {
      await runAiCommand(MAIL_COMMANDS.createLabel, {
        id,
        name: preset.name,
        definition: preset.definition,
      });
    } catch (error) {
      toast.error(`Couldn’t add “${preset.name}”`, { description: describeAiError(error) });
      return;
    }
    if (!preset.hidden) {
      await showLabelInSidebar(id, preset.name).catch((error: unknown) =>
        toast.error('Couldn’t add it to the sidebar', { description: describeAiError(error) }),
      );
    }
    toast.success(`Added “${preset.name}”`, {
      description: 'New mail is checked against it.',
      action: {
        label: 'Review',
        onClick: () => void navigate({ ...asLink(labelsSettings), search: { edit: id } as never }),
      },
    });
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button size="sm" variant="ghost" data-testid="label-presets-menu" />}
      >
        <IconTag aria-hidden />
        AI labels
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" data-testid="label-presets-list">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Add a label that labels itself</DropdownMenuLabel>
          {presets.data.map((preset) => (
            <DropdownMenuItem
              key={preset.key}
              data-testid="label-preset-item"
              data-preset={preset.key}
              onClick={() => void add(preset)}
            >
              {presetTitle(preset)}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Mounted in the inbox header; nothing on a server without AI. */
export function LabelPresetsMenu() {
  return useAiAvailable() ? <PresetsMenu /> : null;
}
