// SPDX-License-Identifier: AGPL-3.0-only

// Zone names from providers resolved to IANA names. Graph's `originalStartTimeZone` and
// `recurrenceTimeZone` can hold an IANA name or a Windows name ("Eastern Standard Time"); IANA is
// tried first, then the Windows → IANA table generated from CLDR `windowsZones.xml`. Custom
// Outlook zones (`tzone://Microsoft/Custom`) and unmapped names resolve to null: the caller keeps
// the UTC instants with `time_zone = null`.

import { WINDOWS_TO_IANA } from './windows-zones.ts';
import { isValidTimeZone } from './zoned.ts';

/** Windows zone name → IANA zone name (CLDR territory `001`). */
export type WindowsZoneTable = Readonly<Record<string, string>> | ReadonlyMap<string, string>;

const MICROSOFT_PREFIX = 'tzone://microsoft/';

/** Graph's own names for UTC; anything else under the `tzone://Microsoft/` prefix is custom. */
const MICROSOFT_UTC = new Set(['utc']);

function isMap(table: WindowsZoneTable): table is ReadonlyMap<string, string> {
  return table instanceof Map;
}

function lookup(table: WindowsZoneTable, name: string): string | undefined {
  if (isMap(table)) return table.get(name);
  return Object.hasOwn(table, name) ? table[name] : undefined;
}

function lookupInsensitive(table: WindowsZoneTable, name: string): string | undefined {
  const exact = lookup(table, name);
  if (exact !== undefined) return exact;
  const wanted = name.toLowerCase();
  const keys: string[] = isMap(table) ? [...table.keys()] : Object.keys(table);
  const key = keys.find((k) => k.toLowerCase() === wanted);
  return key === undefined ? undefined : lookup(table, key);
}

export interface ResolveTimeZoneOptions {
  /** A Windows → IANA table; defaults to the checked-in CLDR table (`windows-zones.ts`). */
  readonly windows?: WindowsZoneTable;
}

/**
 * The IANA zone for a provider zone name, or null when it cannot be known (empty, a custom
 * Outlook zone, an unmapped Windows name, or a mapped name the runtime does not know).
 */
export function resolveTimeZone(
  name: string | null | undefined,
  options: ResolveTimeZoneOptions = {},
): string | null {
  const trimmed = name?.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase().startsWith(MICROSOFT_PREFIX)) {
    return MICROSOFT_UTC.has(trimmed.slice(MICROSOFT_PREFIX.length).toLowerCase()) ? 'UTC' : null;
  }
  // A few Windows names ("UTC") are also IANA names with the same meaning, so IANA first is safe.
  if (isValidTimeZone(trimmed)) return trimmed;
  const mapped = lookupInsensitive(options.windows ?? WINDOWS_TO_IANA, trimmed);
  return mapped !== undefined && isValidTimeZone(mapped) ? mapped : null;
}
