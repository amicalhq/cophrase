// SPDX-License-Identifier: AGPL-3.0-only

// The content-line layer of the iTIP reader (RFC 5545 section 3.1): untrusted bytes in, a tree of
// components with their properties out, within fixed limits. Linear scans only (no regular
// expression runs over unbounded input with backtracking), every limit checked before the work
// it bounds, and no exception escapes: a refusal is a value.

/** Hard limits for invitation parts. */
export const ICS_LIMITS = {
  /** Bytes of the part (checked before decoding). */
  maxBytes: 256 * 1024,
  /** Characters of one unfolded content line. */
  maxLineChars: 16 * 1024,
  /** Components of any kind (`BEGIN:` lines), the calendar included. */
  maxComponents: 50,
  /** Nesting depth: VCALENDAR › VEVENT › VALARM is 3. */
  maxDepth: 4,
  /** Content lines in the whole part. */
  maxProperties: 5000,
  /** Parameters on one content line. */
  maxParams: 32,
  /** Values in one parameter (`MEMBER="a","b"`). */
  maxParamValues: 32,
  /** ATTENDEE lines in one event. */
  maxAttendees: 500,
  /** Content lines that cannot be read before the whole part is refused. */
  maxMalformedLines: 20,
} as const;

export type IcsRefusal =
  | 'too_large'
  | 'line_too_long'
  | 'too_many_components'
  | 'too_deep'
  | 'too_many_properties'
  | 'too_many_attendees'
  | 'malformed'
  | 'not_a_calendar'
  | 'binary';

export interface ContentLine {
  /** Uppercased name. */
  name: string;
  /** Uppercased parameter names; values with quotes removed and RFC 6868 escapes decoded. */
  params: Map<string, string[]>;
  /** The raw value (TEXT escapes not decoded). */
  value: string;
}

export interface Component {
  /** Uppercased name. */
  name: string;
  properties: ContentLine[];
  components: Component[];
}

export type LexResult = { ok: true; calendar: Component } | { ok: false; reason: IcsRefusal };

const BOM = 0xfeff;

/** A control character other than HTAB (RFC 5545 forbids CTLs in values and parameters). */
function isControl(code: number): boolean {
  return (code < 0x20 && code !== 0x09) || code === 0x7f;
}

function isNameChar(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) || // 0-9
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a) || // a-z
    code === 0x2d // -
  );
}

/** RFC 6868 parameter value escapes: `^n` newline, `^'` double quote, `^^` caret. */
function decodeCaret(value: string): string {
  if (!value.includes('^')) return value;
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i]!;
    if (char === '^' && i + 1 < value.length) {
      const next = value[i + 1]!;
      if (next === 'n' || next === 'N') {
        out += '\n';
        i += 1;
        continue;
      }
      if (next === "'") {
        out += '"';
        i += 1;
        continue;
      }
      if (next === '^') {
        out += '^';
        i += 1;
        continue;
      }
    }
    out += char;
  }
  return out;
}

/**
 * Parses one unfolded content line: `name *(";" param) ":" value`. Null when it does not follow
 * the grammar (names of letters, digits and dashes; quoted parameter values without quotes or
 * control characters inside; no control characters in the value).
 */
export function parseContentLine(line: string): ContentLine | null {
  let i = 0;
  while (i < line.length && isNameChar(line.charCodeAt(i))) i += 1;
  if (i === 0 || i > 128) return null;
  const name = line.slice(0, i).toUpperCase();
  const params = new Map<string, string[]>();
  let paramCount = 0;
  while (i < line.length && line[i] === ';') {
    i += 1;
    const start = i;
    while (i < line.length && isNameChar(line.charCodeAt(i))) i += 1;
    if (i === start || i - start > 128 || line[i] !== '=') return null;
    const paramName = line.slice(start, i).toUpperCase();
    i += 1;
    const values: string[] = [];
    for (;;) {
      if (values.length >= ICS_LIMITS.maxParamValues) return null;
      if (line[i] === '"') {
        const close = line.indexOf('"', i + 1);
        if (close < 0) return null;
        const quoted = line.slice(i + 1, close);
        for (let k = 0; k < quoted.length; k += 1) {
          if (isControl(quoted.charCodeAt(k))) return null;
        }
        values.push(decodeCaret(quoted));
        i = close + 1;
      } else {
        const begin = i;
        while (i < line.length) {
          const code = line.charCodeAt(i);
          if (code === 0x3b || code === 0x3a || code === 0x2c || code === 0x22) break; // ; : , "
          if (isControl(code)) return null;
          i += 1;
        }
        values.push(decodeCaret(line.slice(begin, i)));
      }
      if (line[i] === ',') {
        i += 1;
        continue;
      }
      break;
    }
    paramCount += 1;
    if (paramCount > ICS_LIMITS.maxParams) return null;
    // A repeated parameter: the first wins (later ones cannot override what was checked).
    if (!params.has(paramName)) params.set(paramName, values);
  }
  if (line[i] !== ':') return null;
  const value = line.slice(i + 1);
  for (let k = 0; k < value.length; k += 1) {
    if (isControl(value.charCodeAt(k))) return null;
  }
  return { name, params, value };
}

/** Decodes the part as UTF-8 (a BOM dropped); refuses parts over the byte limit or with NULs. */
export function decodePart(
  input: string | Uint8Array,
): { ok: true; text: string } | { ok: false; reason: IcsRefusal } {
  let text: string;
  if (typeof input === 'string') {
    // A string is measured by its UTF-8 length without encoding it when it is clearly within.
    if (input.length > ICS_LIMITS.maxBytes) return { ok: false, reason: 'too_large' };
    if (input.length * 3 > ICS_LIMITS.maxBytes) {
      if (Buffer.byteLength(input, 'utf8') > ICS_LIMITS.maxBytes) {
        return { ok: false, reason: 'too_large' };
      }
    }
    text = input;
  } else {
    if (input.byteLength > ICS_LIMITS.maxBytes) return { ok: false, reason: 'too_large' };
    text = new TextDecoder('utf-8', { fatal: false }).decode(input);
  }
  if (text.charCodeAt(0) === BOM) text = text.slice(1);
  if (text.includes('\u0000')) return { ok: false, reason: 'binary' };
  return { ok: true, text };
}

/**
 * Splits the text into unfolded content lines. CRLF or LF end a line; a lone CR does not (it
 * stays in the line, whose control character then gets the line skipped). A line starting with
 * a space or tab continues the previous one; an empty line ends it, so a continuation after an
 * empty line has nothing to continue and the part is refused (readers that join across the
 * empty line and readers that do not would otherwise disagree).
 */
export function unfold(
  text: string,
): { ok: true; lines: string[] } | { ok: false; reason: IcsRefusal } {
  const lines: string[] = [];
  let current: string[] | null = null;
  let currentLength = 0;
  let start = 0;
  const flush = () => {
    if (current) lines.push(current.join(''));
    current = null;
    currentLength = 0;
  };
  for (let i = 0; i <= text.length; i += 1) {
    const code = i < text.length ? text.charCodeAt(i) : -1;
    const crlf = code === 0x0d && text.charCodeAt(i + 1) === 0x0a;
    if (code !== 0x0a && code !== -1 && !crlf) continue;
    const physical = text.slice(start, i);
    if (crlf) i += 1;
    start = i + 1;
    if (physical.length === 0) {
      flush();
      continue;
    }
    const first = physical.charCodeAt(0);
    if (first === 0x20 || first === 0x09) {
      // A continuation without a line to continue is malformed.
      if (!current) return { ok: false, reason: 'malformed' };
      currentLength += physical.length - 1;
      if (currentLength > ICS_LIMITS.maxLineChars) return { ok: false, reason: 'line_too_long' };
      current.push(physical.slice(1));
      continue;
    }
    flush();
    if (physical.length > ICS_LIMITS.maxLineChars) return { ok: false, reason: 'line_too_long' };
    current = [physical];
    currentLength = physical.length;
    if (lines.length > ICS_LIMITS.maxProperties)
      return { ok: false, reason: 'too_many_properties' };
  }
  flush();
  if (lines.length > ICS_LIMITS.maxProperties) return { ok: false, reason: 'too_many_properties' };
  return { ok: true, lines };
}

/**
 * Builds the component tree: exactly one top-level VCALENDAR, BEGIN/END names matched, depth and
 * component counts within the limits. Content after the calendar's END is ignored; lines that do
 * not parse are skipped up to `maxMalformedLines`.
 */
export function lex(input: string | Uint8Array): LexResult {
  const decoded = decodePart(input);
  if (!decoded.ok) return decoded;
  const unfolded = unfold(decoded.text);
  if (!unfolded.ok) return unfolded;
  const stack: Component[] = [];
  let calendar: Component | null = null;
  let components = 0;
  let malformed = 0;
  for (const line of unfolded.lines) {
    const parsed = parseContentLine(line);
    if (!parsed) {
      malformed += 1;
      if (malformed > ICS_LIMITS.maxMalformedLines) return { ok: false, reason: 'malformed' };
      continue;
    }
    if (parsed.name === 'BEGIN' || parsed.name === 'END') {
      const componentName = parsed.value.trim().toUpperCase();
      if (!/^[A-Z0-9-]{1,64}$/.test(componentName)) return { ok: false, reason: 'malformed' };
      if (parsed.name === 'BEGIN') {
        if (calendar && stack.length === 0) break; // after END:VCALENDAR
        components += 1;
        if (components > ICS_LIMITS.maxComponents) {
          return { ok: false, reason: 'too_many_components' };
        }
        if (stack.length >= ICS_LIMITS.maxDepth) return { ok: false, reason: 'too_deep' };
        if (stack.length === 0 && componentName !== 'VCALENDAR') {
          return { ok: false, reason: 'not_a_calendar' };
        }
        const component: Component = { name: componentName, properties: [], components: [] };
        if (stack.length === 0) calendar = component;
        else stack[stack.length - 1]!.components.push(component);
        stack.push(component);
      } else {
        const open = stack.pop();
        if (!open || open.name !== componentName) return { ok: false, reason: 'malformed' };
      }
      continue;
    }
    const owner = stack[stack.length - 1];
    if (!owner) {
      if (calendar) break; // trailing lines after the calendar
      return { ok: false, reason: 'not_a_calendar' };
    }
    owner.properties.push(parsed);
  }
  if (!calendar) return { ok: false, reason: 'not_a_calendar' };
  if (stack.length > 0) return { ok: false, reason: 'malformed' };
  return { ok: true, calendar };
}
