// SPDX-License-Identifier: AGPL-3.0-only

// Wall-clock ↔ instant conversion on `Intl`, for the Graph adapter and its fake. Graph writes
// take a wall-clock time and a zone name, and an all-day event read under
// `Prefer: outlook.timezone="UTC"` may come back as the UTC instant of its local midnight.
// A nonexistent local time moves forward by the gap and an ambiguous one takes the first instant
// (RFC 5545 3.3.5), as in the calendar module.

/** Graph's name for a zone it could not map to a standard one. */
export const GRAPH_CUSTOM_ZONE = 'tzone://Microsoft/Custom';

/** TZID → IANA name (Windows names through the CLDR table); null when unknown. */
export type GraphZoneResolver = (name: string) => string | null;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let format = formatters.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(zone, format);
  }
  return format;
}

export function isIanaZone(name: string): boolean {
  if (!name || name.includes(' ') || name.startsWith('tzone://')) return false;
  try {
    formatter(name);
    return true;
  } catch {
    return false;
  }
}

/** IANA names as they are, then the resolver (Windows names); null when neither knows it. */
export function resolveGraphZone(
  name: string | null | undefined,
  resolve: GraphZoneResolver | undefined,
): string | null {
  if (!name) return null;
  const trimmed = name.trim();
  if (isIanaZone(trimmed)) return trimmed;
  const resolved = resolve?.(trimmed) ?? null;
  return resolved && isIanaZone(resolved) ? resolved : null;
}

/** The wall clock of `ms` in `zone`, as milliseconds of the same wall clock read as UTC. */
export function wallOf(ms: number, zone: string): number {
  const parts: Record<string, number> = {};
  for (const part of formatter(zone).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return Date.UTC(
    parts.year!,
    parts.month! - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    ms - Math.floor(ms / 1000) * 1000,
  );
}

/** The instant of a wall clock (given as UTC-read milliseconds) in `zone`. */
export function instantOfWall(wall: number, zone: string): number {
  const offsetAt = (ms: number) => wallOf(ms, zone) - ms;
  const before = offsetAt(wall - 86_400_000);
  const after = offsetAt(wall + 86_400_000);
  const valid = [wall - before, wall - after]
    .filter((candidate) => wallOf(candidate, zone) === wall)
    .sort((a, b) => a - b);
  // In a gap neither offset fits: the earlier offset lands after the gap (moved forward).
  return valid[0] ?? wall - before;
}

/** `2026-12-07T10:00:00` for a wall clock given as UTC-read milliseconds. */
export function formatWall(wall: number): string {
  return new Date(wall).toISOString().slice(0, 19);
}

/** Reads Graph's offset-less `dateTime` (7 fractional digits allowed) as UTC-read milliseconds. */
export function parseWall(dateTime: string): number | null {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}(?::\d{2})?)(\.\d+)?$/.exec(dateTime.trim());
  if (!match) return null;
  const ms = Date.parse(`${match[1]}T${match[2]}${match[2]!.length === 5 ? ':00' : ''}Z`);
  if (Number.isNaN(ms)) return null;
  const fraction = match[3] ? Math.floor(Number(`0${match[3]}`) * 1000) : 0;
  return ms + fraction;
}
