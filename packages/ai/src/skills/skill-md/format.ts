// SPDX-License-Identifier: AGPL-3.0-only

// The `SKILL.md` format: YAML front matter, then the prompt as the body.
//
//     ---
//     name: Weekly digest
//     description: One line shown in lists
//     cophrase:
//       slug: weekly_digest
//       context: [{ kind: thread }]
//       tools: none
//       output: text
//       surfaces: [thread, palette]
//       tier: fast
//     ---
//     The prompt.
//
// Reading is defensive: a file is untrusted input. The YAML parses in the core schema with no
// custom tags, no anchors or aliases, no duplicate keys and no warnings; the file is capped in
// bytes. Nothing but the named fields is read: `toolApprovals`, `memories`, `enabled` and any
// unknown key are ignored (and reported), so a file can never carry "always allow" or trust.
import {
  RESERVED_KEYS,
  SKILL_FILE_MAX_BYTES,
  SKILL_PROMPT_MAX_CHARS,
  hasHiddenText,
  replaceHiddenText,
  type SkillConfig,
} from '@cophrase/contracts';
import { ServerError } from '@cophrase/server';
import { createHash } from 'node:crypto';
import { isAlias, isNode, isPair, isScalar, parseDocument, stringify, visit } from 'yaml';

const TOP_KEYS = new Set(['name', 'description', 'cophrase']);
const BLOCK_KEYS = new Set([
  'slug',
  'context',
  'tools',
  'output',
  'outputSchema',
  'surfaces',
  'tier',
]);
/** Present on rows but never taken from a file; each gets its own note. */
const NEVER_READ = new Map<string, string>(
  Object.entries({
    toolApprovals: 'An imported skill starts without “always allow”; it was ignored.',
    memories: 'An imported skill does not read your memories; it was ignored.',
    enabled: 'An imported skill starts disabled until you confirm it; it was ignored.',
    trusted: 'An imported skill is never trusted; it was ignored.',
    confirmed: 'An imported skill is confirmed by you, not by its file; it was ignored.',
  }),
);
const MAX_NOTES = 20;
const MAX_ISSUES = 8;

/** What a file says, before the server checks it against its tools and limits. */
export interface ParsedSkillFile {
  name: unknown;
  description: unknown;
  prompt: string;
  /** The slug the file asks for (unchecked), if any. */
  slug: unknown;
  /** The config fields the file gave; the caller defaults the rest. */
  config: Record<string, unknown>;
  hasBlock: boolean;
  notes: string[];
  /** Hash of the normalized file (the row's `source_hash`). */
  hash: string;
}

function unsafe(message: string, code = 'skill_file_unsafe'): never {
  throw new ServerError('bad_request', message, { code });
}

function invalid(message: string, issues: string[] = []): never {
  throw new ServerError('bad_request', message, {
    code: 'skill_file_invalid',
    issues: issues.slice(0, MAX_ISSUES),
  });
}

/** A key from a file, safe to show: printable and short (hidden characters become `?`). */
export function shown(text: string): string {
  const clean = replaceHiddenText(text, '?');
  return clean.length > 40 ? `${clean.slice(0, 40)}…` : clean;
}

/** Refuses hidden characters in any string (or key) of the parsed front matter. */
function checkText(value: unknown, depth = 0): void {
  if (depth > 64) invalid('The front matter is nested too deeply');
  if (typeof value === 'string') {
    if (hasHiddenText(value, true))
      invalid('The file contains control or direction-changing characters');
  } else if (Array.isArray(value)) {
    for (const item of value) checkText(item, depth + 1);
  } else if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      checkText(key, depth + 1);
      checkText(item, depth + 1);
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Splits `---` front matter from the body; the file is already size-checked. */
function split(text: string): { front: string; body: string } {
  const lines = text.split('\n');
  if (lines[0]?.trimEnd() !== '---') {
    invalid('A SKILL.md file starts with a --- front matter block');
  }
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]!.trimEnd() === '---') {
      return { front: lines.slice(1, i).join('\n'), body: lines.slice(i + 1).join('\n') };
    }
  }
  return invalid('The front matter is not closed with ---');
}

/** Reads a `SKILL.md` file. Throws a `bad_request` ServerError for anything unsafe or malformed. */
export function parseSkillFile(file: string): ParsedSkillFile {
  if (Buffer.byteLength(file, 'utf8') > SKILL_FILE_MAX_BYTES) {
    unsafe('The file is larger than 64 KB', 'skill_file_too_large');
  }
  if (file.includes('\u0000')) unsafe('The file is not text');
  const text = file
    .replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), '')
    .replace(/\r\n?/g, '\n');
  const { front, body } = split(text);

  let data: unknown;
  try {
    const doc = parseDocument(front, {
      version: '1.2',
      schema: 'core',
      customTags: [],
      uniqueKeys: true,
      merge: false,
      strict: true,
      prettyErrors: false,
    });
    if (doc.errors.length > 0) {
      const first = doc.errors[0]!;
      if (first.code === 'DUPLICATE_KEY') unsafe('The front matter repeats a key');
      invalid('The front matter is not valid YAML', [first.message.split('\n')[0] ?? '']);
    }
    // An unknown tag is only a warning in `yaml`; here it is a refusal.
    if (doc.warnings.length > 0) unsafe('The front matter uses a YAML tag, which is not allowed');
    visit(doc, (_key, node) => {
      if (isPair(node) && isScalar(node.key) && RESERVED_KEYS.includes(String(node.key.value))) {
        unsafe('The front matter uses a reserved key name');
      }
      if (isAlias(node)) unsafe('The front matter uses a YAML alias, which is not allowed');
      if (isNode(node) && (node.anchor || node.tag)) {
        unsafe('The front matter uses a YAML anchor or tag, which is not allowed');
      }
    });
    data = doc.toJS({ maxAliasCount: 0 });
  } catch (error) {
    if (error instanceof ServerError) throw error;
    // Nested too deep, or anything else the parser chokes on.
    return invalid('The front matter could not be read');
  }
  if (!isPlainObject(data)) invalid('The front matter is a map of fields');
  checkText(data);
  if (typeof data['name'] === 'string' && hasHiddenText(data['name'], false)) {
    invalid('The name is one line of plain text');
  }

  const notes: string[] = [];
  const note = (text: string) => {
    if (notes.length < MAX_NOTES) notes.push(text);
  };
  const block = data['cophrase'];
  if (block !== undefined && !isPlainObject(block)) invalid('The cophrase block is a map');
  const readKeys = (map: Record<string, unknown>, known: Set<string>, where: string) => {
    for (const key of Object.keys(map)) {
      if (known.has(key)) continue;
      note(NEVER_READ.get(key) ?? `Ignored the unknown field “${shown(key)}”${where}.`);
    }
  };
  readKeys(data, TOP_KEYS, '');
  if (block) readKeys(block, BLOCK_KEYS, ' in cophrase');

  const config: Record<string, unknown> = {};
  for (const key of ['context', 'tools', 'output', 'outputSchema', 'surfaces', 'tier']) {
    const value = block?.[key];
    if (value !== undefined && value !== null) config[key] = value;
  }
  const prompt = body.trim();
  if (hasHiddenText(prompt, true))
    invalid('The prompt contains control or direction-changing characters');
  if (prompt.length === 0) invalid('The prompt (the text after the front matter) is empty');
  if (prompt.length > SKILL_PROMPT_MAX_CHARS) {
    invalid(`The prompt is longer than ${SKILL_PROMPT_MAX_CHARS} characters`);
  }
  return {
    name: data['name'],
    description: data['description'] ?? '',
    prompt,
    slug: block?.['slug'],
    config,
    hasBlock: block !== undefined,
    notes,
    hash: createHash('sha256').update(text).digest('hex'),
  };
}

/** The slug a name asks for when the file gave none (or an unusable one). */
export function slugFromName(name: string): string {
  let slug = name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!/^[a-z]/.test(slug)) slug = `s_${slug}`;
  slug = slug.slice(0, 32).replace(/_+$/, '');
  return slug.length >= 2 ? slug : 'skill';
}

export interface SkillFileFields {
  name: string;
  description: string;
  prompt: string;
  slug: string;
  config: SkillConfig;
}

/** Writes a skill as a `SKILL.md` file: no id, revision, approvals, memories or origin. */
export function serializeSkill(skill: SkillFileFields): string {
  const { config } = skill;
  const block: Record<string, unknown> = {
    slug: skill.slug,
    context: config.context,
    tools: config.tools,
    output: config.output,
  };
  if (config.outputSchema) block['outputSchema'] = config.outputSchema;
  block['surfaces'] = config.surfaces;
  block['tier'] = config.tier;
  const front = stringify(
    { name: skill.name, description: skill.description, cophrase: block },
    { lineWidth: 0, indent: 2 },
  );
  return `---\n${front}---\n${skill.prompt}\n`;
}
