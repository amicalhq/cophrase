// SPDX-License-Identifier: AGPL-3.0-only

import { APPEARANCE_RADII, type UserSettingValue } from '@cophrase/contracts';
import {
  BUILT_IN_THEMES,
  exportTheme,
  isBuiltInThemeId,
  type ColorSchemePreference,
  type DensityName,
  type Theme,
  type ThemeSeeds,
  glassContrastIssues,
} from '@cophrase/theme';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Card,
  CardRow,
  ColorField,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  NativeSelect,
  SettingsSection,
  SkeletonRows,
  Switch,
  ThemeChip,
  ToggleGroup,
  ToggleGroupItem,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  cn,
  toast,
  useTheme,
} from '@cophrase/ui';
import {
  IconAlertTriangle,
  IconChevronDown,
  IconCopy,
  IconDownload,
  IconFileImport,
  IconPlus,
  IconTrash,
} from '@tabler/icons-react';
import { useId, useState } from 'react';
import { DEFAULT_APPEARANCE, useAppearance } from '../../appearance.tsx';
import {
  copyTheme,
  editSeed,
  replaceTheme,
  resetAppearance,
  summarizeIssues,
  themeFileName,
  uniqueThemeId,
  type SeedEdit,
} from './appearance-logic.ts';
import { ImportThemeDialog } from './appearance-import.tsx';
import { radioGroupKeyDown } from '../../radio-keys.ts';
import { userMessage } from '../../errors.ts';

type Appearance = UserSettingValue<'appearance'>;

const SCHEMES: { value: ColorSchemePreference; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

const DENSITIES: { value: DensityName; label: string }[] = [
  { value: 'compact', label: 'Compact' },
  { value: 'default', label: 'Default' },
];

const RADIUS_LABELS: Record<Appearance['radius'], string> = {
  none: 'None',
  small: 'Small',
  default: 'Theme',
  large: 'Large',
};

const FONT_LABELS: Record<Appearance['font'], string> = {
  inter: 'Inter',
  system: 'System font',
};

const ICON = { size: 16, stroke: 1.75 } as const;

/**
 * A tiny drawing of the app in one mode: the base with a sidebar, and the content frame with a
 * few lines. The `light` / `dark` class scopes the theme tokens to that mode.
 */
function ModeSketch({ mode, className }: { mode: 'light' | 'dark'; className?: string }) {
  return (
    <div className={cn(mode, 'flex h-full gap-1 bg-sidebar p-1.5', className)}>
      <div className="flex w-4 shrink-0 flex-col gap-1 pt-0.5">
        <div className="h-0.5 w-full rounded-full bg-fg-faint" />
        <div className="h-0.5 w-2/3 rounded-full bg-fg-faint" />
        <div className="h-0.5 w-full rounded-full bg-fg-faint" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1 rounded-sm bg-background p-1.5 ring-1 ring-border">
        <div className="h-0.5 w-3/4 rounded-full bg-fg-tertiary" />
        <div className="h-0.5 w-1/2 rounded-full bg-fg-faint" />
        <div className="h-0.5 w-2/3 rounded-full bg-fg-faint" />
        <div className="mt-auto h-1 w-1/3 self-end rounded-full bg-brand" />
      </div>
    </div>
  );
}

export function ModePicker({ label = 'Mode' }: { label?: string }) {
  const labelId = useId();
  const { preference, setPreference } = useTheme();
  return (
    <CardRow label={<span id={labelId}>{label}</span>}>
      <div
        role="radiogroup"
        aria-labelledby={labelId}
        data-testid="appearance-mode"
        className="flex gap-2.5"
        onKeyDown={(event) =>
          radioGroupKeyDown(
            event,
            SCHEMES.map((scheme) => scheme.value),
            preference,
            setPreference,
          )
        }
      >
        {SCHEMES.map(({ value, label: name }) => {
          const selected = preference === value;
          return (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={name}
              tabIndex={selected ? 0 : -1}
              onClick={() => setPreference(value)}
              className="group flex flex-col items-center gap-1.5 rounded-md outline-none"
            >
              <span
                className={cn(
                  'flex h-12 w-20 overflow-hidden rounded-md ring-1 ring-border transition-shadow duration-(--cp-duration-fast) group-hover:ring-border-strong group-focus-visible:ring-2 group-focus-visible:ring-ring',
                  selected && 'ring-2 ring-brand group-hover:ring-brand',
                )}
              >
                {value === 'system' ? (
                  // One picture, the left half light and the right half dark.
                  <>
                    <span className="flex w-1/2 overflow-hidden">
                      <ModeSketch mode="light" className="w-20 shrink-0" />
                    </span>
                    <span className="flex w-1/2 justify-end overflow-hidden">
                      <ModeSketch mode="dark" className="w-20 shrink-0" />
                    </span>
                  </>
                ) : (
                  <ModeSketch mode={value} className="w-full" />
                )}
              </span>
              <span className={cn('text-xs', selected ? 'text-fg' : 'text-fg-tertiary')}>
                {name}
              </span>
            </button>
          );
        })}
      </div>
    </CardRow>
  );
}

/** The theme menu: built-in themes, the user's own, and a way to start a new one. */
export function ThemeMenu({
  onNewTheme,
  onImport,
}: {
  onNewTheme?: () => void;
  onImport?: () => void;
}) {
  const { appearance, patchAppearance, customThemes, selectedTheme } = useAppearance();
  const { mode } = useTheme();
  const select = (themeId: string) =>
    void patchAppearance({ themeId }).catch(() => toast('Couldn’t change the theme'));
  const item = (theme: Theme) => (
    <DropdownMenuRadioItem
      key={theme.id}
      value={theme.id}
      closeOnClick
      data-testid={`theme-option-${theme.id}`}
    >
      <ThemeChip theme={theme} mode={mode} />
      <span className="truncate">{theme.name}</span>
    </DropdownMenuRadioItem>
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="outline"
            size="sm"
            data-testid="appearance-theme"
            aria-label={`Theme: ${selectedTheme.name}`}
            className="w-44 justify-between"
          />
        }
      >
        <span className="flex min-w-0 items-center gap-2">
          <ThemeChip theme={selectedTheme} mode={mode} />
          <span className="truncate">{selectedTheme.name}</span>
        </span>
        <IconChevronDown {...ICON} className="text-fg-tertiary" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuRadioGroup value={appearance.themeId} onValueChange={select}>
          <DropdownMenuGroup>
            <DropdownMenuLabel>Built-in</DropdownMenuLabel>
            {BUILT_IN_THEMES.map(item)}
          </DropdownMenuGroup>
          {customThemes.length > 0 ? (
            <DropdownMenuGroup>
              <DropdownMenuLabel>Your themes</DropdownMenuLabel>
              {customThemes.map(item)}
            </DropdownMenuGroup>
          ) : null}
        </DropdownMenuRadioGroup>
        {onNewTheme || onImport ? <DropdownMenuSeparator /> : null}
        {onNewTheme ? (
          <DropdownMenuItem onClick={onNewTheme} data-testid="appearance-new-theme">
            <IconPlus {...ICON} />
            New theme from {selectedTheme.name}
          </DropdownMenuItem>
        ) : null}
        {onImport ? (
          <DropdownMenuItem onClick={onImport}>
            <IconFileImport {...ICON} />
            Import theme…
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function IconAction({
  label,
  onClick,
  children,
  testId,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
  testId: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            data-testid={testId}
            onClick={onClick}
            className="text-fg-tertiary"
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/** Shown under the colors when an edit would make text hard to read; nothing is saved yet. */
function ContrastWarning({
  edit,
  onCancel,
  onSave,
}: {
  edit: SeedEdit;
  onCancel: () => void;
  onSave: () => void;
}) {
  return (
    <div
      role="alert"
      data-testid="appearance-contrast-warning"
      className="flex items-start gap-3 bg-hover px-(--card-spacing) py-3 not-last:border-b not-last:border-border"
    >
      <IconAlertTriangle {...ICON} className="mt-0.5 shrink-0 text-destructive" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="text-ui font-medium text-fg">This color makes some text hard to read</p>
        <ul className="text-xs text-fg-secondary">
          {summarizeIssues(edit.issues).map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        <div className="mt-1.5 flex gap-2">
          <Button size="sm" variant="outline" onClick={onCancel}>
            Keep current color
          </Button>
          <Button size="sm" variant="ghost" onClick={onSave} data-testid="appearance-save-anyway">
            Save anyway
          </Button>
        </div>
      </div>
    </div>
  );
}

function downloadTheme(theme: Theme) {
  const url = URL.createObjectURL(new Blob([exportTheme(theme)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = themeFileName(theme);
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function CustomThemeSection({ theme }: { theme: Theme }) {
  const nameId = useId();
  const { customThemes, saveThemes } = useAppearance();
  const [name, setName] = useState(theme.name);
  const [confirming, setConfirming] = useState(false);
  const [lastId, setLastId] = useState(theme.id);
  if (lastId !== theme.id) {
    setLastId(theme.id);
    setName(theme.name);
  }

  const rename = () => {
    const next = name.trim().slice(0, 80);
    if (!next) return setName(theme.name);
    if (next !== theme.name)
      void saveThemes(replaceTheme(customThemes, { ...theme, name: next })).catch(
        (error: unknown) =>
          toast('Couldn’t rename the theme', {
            description: userMessage(error),
          }),
      );
  };

  const remove = () => {
    setConfirming(false);
    // A selected theme that no longer exists resolves to the default, so the list goes first.
    void saveThemes(
      customThemes.filter((existing) => existing.id !== theme.id),
      DEFAULT_APPEARANCE.themeId,
    )
      .then(() => toast(`Deleted “${theme.name}”`))
      .catch(() => toast('Couldn’t delete the theme'));
  };

  return (
    <SettingsSection title="Custom theme" data-testid="appearance-custom-theme">
      <Card>
        <CardRow label="Name" htmlFor={nameId}>
          <Input
            id={nameId}
            data-testid="appearance-theme-name"
            className="w-56"
            maxLength={80}
            value={name}
            onChange={(event) => setName(event.target.value)}
            onBlur={rename}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur();
            }}
          />
        </CardRow>
        <CardRow label="Theme file" description="JSON you can share or import on another computer.">
          <Button
            size="sm"
            variant="outline"
            data-testid="appearance-export"
            onClick={() => downloadTheme(theme)}
          >
            <IconDownload {...ICON} />
            Export
          </Button>
          <Button
            size="sm"
            variant="destructive"
            data-testid="appearance-delete"
            onClick={() => setConfirming(true)}
          >
            <IconTrash {...ICON} />
            Delete
          </Button>
        </CardRow>
      </Card>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent data-testid="appearance-delete-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{theme.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              The app switches back to the default theme. Export the theme first if you might want
              it again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button variant="destructive" onClick={remove}>
              Delete theme
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  );
}

export function AppearancePage() {
  const fontId = useId();
  const {
    appearance,
    patchAppearance,
    setAppearance,
    customThemes,
    storedThemeIds,
    saveThemes,
    selectedTheme,
    resolvedTheme,
    ready,
  } = useAppearance();
  const { mode, density, setDensity } = useTheme();
  const [pending, setPending] = useState<SeedEdit | null>(null);
  const [importing, setImporting] = useState(false);
  const builtIn = isBuiltInThemeId(selectedTheme.id);
  const modeName = mode === 'dark' ? 'dark' : 'light';

  const failed = (what: string) => (error: unknown) =>
    void toast(what, { description: userMessage(error) });

  const patch = (next: Partial<Appearance>) =>
    void patchAppearance(next).catch(() => toast('Couldn’t save the appearance'));

  const saveEdit = async ({ theme, created, mode: editMode }: SeedEdit) => {
    setPending(null);
    if (created) {
      await saveThemes([...customThemes, theme], theme.id);
      toast(`Saved as “${theme.name}”`, {
        description: 'Built-in themes don’t change, so your colors went into a copy.',
      });
    } else {
      // Only this edit's mode: anything changed since (a rename) stays.
      const current = customThemes.find((existing) => existing.id === theme.id) ?? theme;
      await saveThemes(
        replaceTheme(customThemes, {
          ...current,
          colors: { ...current.colors, [editMode]: theme.colors[editMode] },
        }),
      );
    }
  };

  /** False when the edit waits for the contrast warning (the field then shows the old color). */
  const changeSeed = (seed: keyof ThemeSeeds, value: string): boolean => {
    setPending(null);
    const edit = editSeed(selectedTheme, mode, seed, value, customThemes, () =>
      uniqueThemeId(storedThemeIds),
    );
    if (edit.issues.length > 0) {
      setPending(edit);
      return false;
    }
    void saveEdit(edit).catch(failed('Couldn’t save the theme'));
    return true;
  };

  // A warning is about one edit of one theme in one mode; it goes when either changes.
  const pendingKey = `${selectedTheme.id}:${mode}`;
  const [lastPendingKey, setLastPendingKey] = useState(pendingKey);
  if (lastPendingKey !== pendingKey) {
    setLastPendingKey(pendingKey);
    setPending(null);
  }

  const newTheme = () => {
    const created = copyTheme(selectedTheme, customThemes, uniqueThemeId(storedThemeIds));
    void saveThemes([...customThemes, created], created.id)
      .then(() => toast(`Created “${created.name}”`))
      .catch(failed('Couldn’t create the theme'));
  };

  const copyJson = () => {
    void navigator.clipboard
      .writeText(exportTheme(selectedTheme))
      .then(() => toast('Theme copied as JSON'))
      .catch(() => toast('Couldn’t copy to the clipboard'));
  };

  const reset = () => {
    const previous = appearance;
    void setAppearance(resetAppearance(appearance, DEFAULT_APPEARANCE))
      .then(() =>
        toast('Appearance reset', {
          action: {
            label: 'Undo',
            onClick: () => void setAppearance(previous).catch(failed('Couldn’t undo the reset')),
          },
        }),
      )
      .catch(() => toast('Couldn’t reset the appearance'));
  };

  // Edits before the first sync would fail (or overwrite stored choices with defaults).
  if (!ready) return <SkeletonRows count={6} />;

  const colors = selectedTheme.colors[mode];
  const seedHint = builtIn
    ? `${modeName[0]!.toUpperCase()}${modeName.slice(1)} mode. Changing it saves a copy of the theme.`
    : `${modeName[0]!.toUpperCase()}${modeName.slice(1)} mode.`;

  const glassIssues = (['light', 'dark'] as const).flatMap((m) =>
    glassContrastIssues(resolvedTheme.colors[m]).map((issue) => ({ ...issue, mode: m })),
  );
  return (
    <>
      <SettingsSection title="Visual style">
        <Card>
          <ModePicker />
        </Card>
        <Card>
          <CardRow label="Theme">
            <IconAction
              label="Import theme"
              testId="appearance-import"
              onClick={() => setImporting(true)}
            >
              <IconFileImport {...ICON} />
            </IconAction>
            <IconAction label="Copy theme as JSON" testId="appearance-copy" onClick={copyJson}>
              <IconCopy {...ICON} />
            </IconAction>
            <ThemeMenu onNewTheme={newTheme} onImport={() => setImporting(true)} />
          </CardRow>
          <CardRow
            label="Accent"
            description={
              appearance.accent ? (
                <button
                  type="button"
                  className="text-xs text-fg-tertiary underline-offset-2 hover:text-fg hover:underline"
                  onClick={() => patch({ accent: null })}
                  data-testid="appearance-accent-reset"
                >
                  Use the theme’s accent
                </button>
              ) : (
                'From the theme, in both modes.'
              )
            }
          >
            <ColorField
              label="Accent"
              data-testid="appearance-accent"
              value={resolvedTheme.colors[mode].accent}
              onCommit={(accent) => {
                patch({ accent });
              }}
            />
          </CardRow>
          <CardRow label="Background" description={seedHint}>
            <ColorField
              label="Background"
              data-testid="appearance-background"
              value={colors.surfaceApp}
              onCommit={(value) => changeSeed('background', value)}
            />
          </CardRow>
          <CardRow label="Foreground" description={seedHint}>
            <ColorField
              label="Foreground"
              data-testid="appearance-foreground"
              value={colors.textPrimary}
              onCommit={(value) => changeSeed('foreground', value)}
            />
          </CardRow>
          {pending ? (
            <ContrastWarning
              edit={pending}
              onCancel={() => setPending(null)}
              onSave={() => void saveEdit(pending).catch(failed('Couldn’t save the theme'))}
            />
          ) : null}
          <CardRow label="Font" htmlFor={fontId}>
            <NativeSelect
              id={fontId}
              data-testid="appearance-font"
              className="w-44"
              value={appearance.font}
              onChange={(event) => patch({ font: event.target.value as Appearance['font'] })}
            >
              {Object.entries(FONT_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </NativeSelect>
          </CardRow>
          <CardRow label="Density" description="Row height and spacing in lists.">
            <ToggleGroup
              aria-label="Density"
              variant="segmented"
              size="sm"
              value={[density]}
              onValueChange={(value: string[]) => {
                const next = value[0] as DensityName | undefined;
                if (next) setDensity(next);
              }}
            >
              {DENSITIES.map(({ value, label }) => (
                <ToggleGroupItem key={value} value={value}>
                  {label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </CardRow>
          <CardRow label="Corners" description="Roundness of buttons, menus and panels.">
            <ToggleGroup
              aria-label="Corners"
              data-testid="appearance-radius"
              variant="segmented"
              size="sm"
              value={[appearance.radius]}
              onValueChange={(value: string[]) => {
                const next = value[0] as Appearance['radius'] | undefined;
                if (next) patch({ radius: next });
              }}
            >
              {APPEARANCE_RADII.map((value) => (
                <ToggleGroupItem key={value} value={value}>
                  {RADIUS_LABELS[value]}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </CardRow>
          <CardRow
            label="Frosted surfaces"
            description="Translucent cards over the wallpaper on Home. Off when the system reduces transparency."
          >
            <Switch
              aria-label="Frosted surfaces"
              data-testid="appearance-glass"
              checked={appearance.glass}
              onCheckedChange={(glass: boolean) => patch({ glass })}
            />
          </CardRow>
          {appearance.glass && glassIssues.length > 0 ? (
            <p
              role="status"
              className="px-4 pb-3 text-xs text-fg-secondary"
              data-testid="appearance-glass-warning"
            >
              This theme’s secondary text is hard to read on frosted cards over some wallpapers
              (lowest {glassIssues[0]!.ratio.toFixed(1)}:1 in {glassIssues[0]!.mode} mode). Darken
              the foreground or turn frosted surfaces off.
            </p>
          ) : null}
        </Card>
        <div className="flex justify-end">
          <Button
            variant="ghost"
            size="sm"
            data-testid="appearance-reset"
            className="-mr-2 text-fg-tertiary"
            onClick={reset}
          >
            Reset to defaults
          </Button>
        </div>
      </SettingsSection>

      {builtIn ? null : <CustomThemeSection theme={selectedTheme} />}

      <ImportThemeDialog open={importing} onOpenChange={setImporting} />
    </>
  );
}
