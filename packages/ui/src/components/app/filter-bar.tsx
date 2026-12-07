// SPDX-License-Identifier: AGPL-3.0-only

// A filter bar for lists: an "Add filter" menu and a row of chips, one per active filter, each
// reading `Field is Value` with its value editable in place and a remove button. Built on the
// menu primitives here.
import { IconFilter2, IconX } from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/button.tsx';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu.tsx';

export interface FilterOption {
  value: string;
  label: string;
  /** A small leading mark (an account dot, a label swatch). */
  icon?: React.ReactNode;
}

/** A set field whose value is one of its options (an unknown value shows no chip). */
function isShown(field: FilterField): boolean {
  return field.value !== undefined && field.options.some((o) => o.value === field.value);
}

export interface FilterField {
  id: string;
  label: string;
  icon?: React.ReactNode;
  options: readonly FilterOption[];
  value: string | undefined;
  onChange: (value: string | undefined) => void;
}

function OptionItems({ field }: { field: FilterField }) {
  return (
    <DropdownMenuRadioGroup
      value={field.value ?? ''}
      onValueChange={(value: string) => field.onChange(value || undefined)}
    >
      {field.options.map((option) => (
        <DropdownMenuRadioItem
          key={option.value}
          value={option.value}
          data-testid={`filter-option-${field.id}`}
        >
          {option.icon}
          <span className="truncate">{option.label}</span>
        </DropdownMenuRadioItem>
      ))}
    </DropdownMenuRadioGroup>
  );
}

/** The "Filter" button: one submenu per field that isn't set yet. */
export function FilterMenu({
  fields,
  className,
}: {
  fields: readonly FilterField[];
  className?: string;
}) {
  const open = fields.filter((f) => f.value === undefined && f.options.length > 0);
  const active = fields.filter(isShown).length;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            data-testid="filter-add"
            aria-label={active > 0 ? `Filter, ${active} active` : 'Filter'}
            className={className}
          />
        }
      >
        <IconFilter2 stroke={1.75} />
        <span className="max-md:sr-only">Filter</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        {open.length === 0 ? (
          <DropdownMenuLabel>Every filter is set</DropdownMenuLabel>
        ) : (
          open.map((field) => (
            <DropdownMenuSub key={field.id}>
              <DropdownMenuSubTrigger data-testid={`filter-field-${field.id}`}>
                {field.icon}
                {field.label}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-80 w-56">
                <OptionItems field={field} />
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ))
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** One active filter: `Field is Value`, the value a menu, then remove. */
export function FilterChip({ field }: { field: FilterField }) {
  const option = field.options.find((o) => o.value === field.value);
  if (!option) return null;
  return (
    <div
      data-slot="filter-chip"
      data-testid={`filter-chip-${field.id}`}
      className="inline-flex h-6 max-w-64 items-center rounded-md border border-border bg-panel text-xs text-fg-secondary dark:border-border-strong"
    >
      <span className="flex items-center gap-1 pr-1 pl-2 [&_svg]:size-3.5 [&_svg]:text-fg-tertiary">
        {field.icon}
        {field.label}
      </span>
      <span className="px-1 text-fg-tertiary">is</span>
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={`${field.label}: ${option.label}. Change`}
          className="flex h-full min-w-0 items-center gap-1 px-1.5 font-medium text-fg outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-hover"
        >
          {option.icon}
          <span className="truncate">{option.label}</span>
        </DropdownMenuTrigger>
        <DropdownMenuContent className="max-h-80 w-56">
          <OptionItems field={field} />
        </DropdownMenuContent>
      </DropdownMenu>
      <button
        type="button"
        aria-label={`Remove ${field.label} filter`}
        data-testid={`filter-remove-${field.id}`}
        onClick={() => {
          // The chip goes away with its button: keep focus in the bar, on the Filter button.
          document.querySelector<HTMLElement>('[data-slot="filter-add"]')?.focus();
          field.onChange(undefined);
        }}
        className="flex h-full items-center rounded-r-md border-l border-border px-1 text-fg-tertiary outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring dark:border-border-strong"
      >
        <IconX className="size-3" />
      </button>
    </div>
  );
}

/** The row of active filters under a list header; renders nothing when none is set. */
export function FilterChips({
  fields,
  onClear,
  summary,
  className,
}: {
  fields: readonly FilterField[];
  onClear: () => void;
  /** A short line after the chips, e.g. the result count. */
  summary?: React.ReactNode;
  className?: string;
}) {
  const active = fields.filter(isShown);
  if (active.length === 0) return null;
  return (
    <div
      role="group"
      aria-label="Active filters"
      data-testid="filter-chips"
      className={cn('flex flex-wrap items-center gap-1.5 px-gutter pt-1 pb-2', className)}
    >
      {active.map((field) => (
        <FilterChip key={field.id} field={field} />
      ))}
      {active.length > 1 ? (
        <Button variant="ghost" size="xs" onClick={onClear} data-testid="filter-clear">
          Clear
        </Button>
      ) : null}
      {summary ? <span className="ml-auto text-xs text-fg-tertiary">{summary}</span> : null}
    </div>
  );
}
