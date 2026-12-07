// SPDX-License-Identifier: AGPL-3.0-only

// Model-facing JSON schemas in the strict form that providers with strict structured outputs
// accept: every node typed, every object closed (`additionalProperties: false`) with all of its
// properties listed in `required`, optional properties asked as nullable, unions as `anyOf`, and
// no validation keywords (lengths, ranges, patterns, formats, defaults). What the strict form
// cannot say is checked after parsing: the answer is turned back into the original shape
// (`restoreOptional` drops a null the original schema did not allow) and parsed with the caller's
// Zod schema, so its limits, refinements and defaults still apply.
//
// Every structured call goes through `strictOutput` (in `runtime.structured`); the classify
// schema is written in the strict form by hand. `strictSchemaProblems` lists what a strict
// provider would refuse; the fake provider uses it to refuse such schemas like one would.
import { jsonSchema, type Schema } from 'ai';
import { z } from 'zod';

export type JsonSchemaNode = Record<string, unknown>;

/** Keywords a strict schema does not carry: validation happens after parsing instead. */
const DROPPED_KEYWORDS = [
  '$schema',
  'default',
  'examples',
  'format',
  'pattern',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minProperties',
  'maxProperties',
  'propertyNames',
  'patternProperties',
] as const;

/** Keywords a strict provider refuses or that the strict form never needs. */
const REFUSED_KEYWORDS = [
  ...DROPPED_KEYWORDS,
  'const',
  'oneOf',
  'allOf',
  'not',
  'if',
  'then',
  'else',
  'dependentSchemas',
  'dependentRequired',
  'unevaluatedProperties',
] as const;

const isNode = (value: unknown): value is JsonSchemaNode =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function types(node: JsonSchemaNode): string[] {
  if (typeof node.type === 'string') return [node.type];
  if (Array.isArray(node.type)) return node.type.filter((t): t is string => typeof t === 'string');
  return [];
}

function definitionsOf(root: JsonSchemaNode): Record<string, JsonSchemaNode> {
  return {
    ...(isNode(root.definitions) ? (root.definitions as Record<string, JsonSchemaNode>) : {}),
    ...(isNode(root.$defs) ? (root.$defs as Record<string, JsonSchemaNode>) : {}),
  };
}

function resolve(node: JsonSchemaNode, root: JsonSchemaNode): JsonSchemaNode {
  let current = node;
  for (let hops = 0; typeof current.$ref === 'string' && hops < 32; hops += 1) {
    const name = /^#\/(?:definitions|\$defs)\/(.+)$/.exec(current.$ref)?.[1];
    const target = name === undefined ? undefined : definitionsOf(root)[name];
    if (!target) return current;
    current = target;
  }
  return current;
}

function acceptsNull(node: JsonSchemaNode, root: JsonSchemaNode): boolean {
  const target = resolve(node, root);
  if (types(target).includes('null')) return true;
  if (Array.isArray(target.enum) && target.enum.includes(null)) return true;
  if (target.const === null) return true;
  const union = target.anyOf ?? target.oneOf;
  return Array.isArray(union) && union.some((b) => isNode(b) && acceptsNull(b, root));
}

const jsonType = (value: unknown): string | null =>
  value === null
    ? 'null'
    : typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? typeof value
      : null;

function convert(node: unknown, root: JsonSchemaNode): unknown {
  if (!isNode(node)) return node;
  const out: JsonSchemaNode = {};
  for (const [key, value] of Object.entries(node)) {
    if ((DROPPED_KEYWORDS as readonly string[]).includes(key)) continue;
    out[key] = value;
  }
  if ('const' in out) {
    const value = out.const;
    delete out.const;
    out.enum = [value];
    const type = jsonType(value);
    if (out.type === undefined && type) out.type = type;
  }
  if (Array.isArray(out.oneOf)) {
    out.anyOf = [...((out.anyOf as unknown[] | undefined) ?? []), ...(out.oneOf as unknown[])];
    delete out.oneOf;
  }
  if (Array.isArray(out.allOf) && out.allOf.length === 1 && isNode(out.allOf[0])) {
    const [only] = out.allOf as JsonSchemaNode[];
    delete out.allOf;
    Object.assign(out, { ...only, ...out });
  }
  if (Array.isArray(out.anyOf)) out.anyOf = out.anyOf.map((branch) => convert(branch, root));
  if (types(out).includes('object') || isNode(out.properties)) {
    const properties = isNode(out.properties) ? out.properties : {};
    const required = new Set(Array.isArray(out.required) ? (out.required as string[]) : []);
    const converted: JsonSchemaNode = {};
    for (const [key, child] of Object.entries(properties)) {
      const strict = convert(child, root);
      converted[key] =
        required.has(key) || !isNode(child) || acceptsNull(child, root)
          ? strict
          : { anyOf: [strict, { type: 'null' }] };
    }
    if (out.type === undefined) out.type = 'object';
    out.properties = converted;
    out.required = Object.keys(converted);
    out.additionalProperties = false;
  }
  if (types(out).includes('array') && isNode(out.items)) out.items = convert(out.items, root);
  for (const key of ['definitions', '$defs'] as const) {
    if (!isNode(out[key])) continue;
    out[key] = Object.fromEntries(
      Object.entries(out[key]).map(([name, child]) => [name, convert(child, root)]),
    );
  }
  return out;
}

function referencedNames(node: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(node)) {
    for (const item of node) referencedNames(item, into);
  } else if (isNode(node)) {
    for (const [key, value] of Object.entries(node)) {
      if (key === 'definitions' || key === '$defs') continue;
      if (key === '$ref' && typeof value === 'string') {
        const name = /^#\/(?:definitions|\$defs)\/(.+)$/.exec(value)?.[1];
        if (name !== undefined) into.add(name);
      } else referencedNames(value, into);
    }
  }
  return into;
}

/**
 * The strict form of a JSON schema (see the file comment). Definitions no node points at any
 * more (a record's value schema, dropped with the record's open properties) are removed.
 */
export function strictJsonSchema(schema: JsonSchemaNode): JsonSchemaNode {
  const out = convert(schema, schema) as JsonSchemaNode;
  // A definition stays when the tree, or a definition that stays, points at it.
  for (const key of ['definitions', '$defs'] as const) {
    if (!isNode(out[key])) continue;
    const defs = out[key];
    const kept = referencedNames({ ...out, [key]: undefined });
    for (let grew = true; grew;) {
      grew = false;
      for (const name of [...kept]) {
        for (const inner of referencedNames(defs[name])) {
          if (!kept.has(inner)) {
            kept.add(inner);
            grew = true;
          }
        }
      }
    }
    const pruned = Object.fromEntries(Object.entries(defs).filter(([name]) => kept.has(name)));
    if (Object.keys(pruned).length > 0) out[key] = pruned;
    else delete out[key];
  }
  return out;
}

/**
 * The JSON schema of a Zod schema as the model is asked it: the parser's input side (a field
 * with a default may be left out), definitions inlined unless recursive, and custom types (the
 * prefixed ids, which have no JSON Schema form) as strings.
 */
export function zodJsonSchema(schema: z.ZodType): JsonSchemaNode {
  return z.toJSONSchema(schema, {
    target: 'draft-7',
    io: 'input',
    reused: 'inline',
    unrepresentable: 'any',
    override: (context) => {
      const def = (context.zodSchema as { _zod?: { def?: { type?: string } } })._zod?.def;
      if (def?.type === 'custom') context.jsonSchema.type = 'string';
    },
  });
}

function branchFits(value: unknown, branch: JsonSchemaNode, root: JsonSchemaNode): boolean {
  const target = resolve(branch, root);
  const kind = jsonType(value) ?? (Array.isArray(value) ? 'array' : isNode(value) ? 'object' : '');
  const allowed = types(target);
  const typeFits =
    allowed.length === 0 ||
    allowed.includes(kind) ||
    (kind === 'number' && allowed.includes('integer'));
  if (!typeFits) return false;
  if (Array.isArray(target.enum) && !target.enum.includes(value)) return false;
  if ('const' in target && target.const !== value) return false;
  if (kind !== 'object' || !isNode(target.properties)) return true;
  // Objects: every fixed-value property (a discriminator) agrees, and no key is foreign.
  const record = value as JsonSchemaNode;
  const properties = target.properties as Record<string, JsonSchemaNode>;
  for (const [key, child] of Object.entries(properties)) {
    const fixed = resolve(child, root);
    if (!(key in record)) continue;
    if ('const' in fixed && fixed.const !== record[key]) return false;
    if (Array.isArray(fixed.enum) && fixed.enum.length === 1 && fixed.enum[0] !== record[key]) {
      return false;
    }
  }
  return target.additionalProperties !== false || Object.keys(record).every((k) => k in properties);
}

function restore(value: unknown, node: JsonSchemaNode, root: JsonSchemaNode): unknown {
  const target = resolve(node, root);
  const union = target.anyOf ?? target.oneOf;
  if (Array.isArray(union)) {
    const branch = union.find((b): b is JsonSchemaNode => isNode(b) && branchFits(value, b, root));
    return branch ? restore(value, branch, root) : value;
  }
  if (Array.isArray(value)) {
    return isNode(target.items)
      ? value.map((item) => restore(item, target.items as never, root))
      : value;
  }
  if (!isNode(value) || !isNode(target.properties)) return value;
  const properties = target.properties as Record<string, JsonSchemaNode>;
  const required = new Set(Array.isArray(target.required) ? (target.required as string[]) : []);
  const out: JsonSchemaNode = {};
  for (const [key, child] of Object.entries(value)) {
    const schema = properties[key];
    if (!schema) {
      out[key] = child;
      continue;
    }
    if (child === null && !required.has(key) && !acceptsNull(schema, root)) continue;
    out[key] = restore(child, schema, root);
  }
  return out;
}

/**
 * An answer to a strict schema in the original schema's shape: a null for an optional property
 * whose schema does not allow null is dropped (the property is left out), at any depth.
 */
export function restoreOptional(value: unknown, original: JsonSchemaNode): unknown {
  return restore(value, original, original);
}

/**
 * The output schema of a structured call: the strict form of `shape` (default: `schema`) is
 * what the model is asked; its answer is restored to the original shape and parsed with
 * `schema`, and a mismatch is a failed parse (the SDK's no-object error). `enum` keywords
 * survive the strict form (strict providers accept them).
 */
export function strictOutput<T>(
  schema: z.ZodType<T>,
  shape: z.ZodType = schema,
  /** Narrows the asked schema with what is known per call (an `enum` of the allowed ids). */
  narrow: (schema: JsonSchemaNode) => JsonSchemaNode = (node) => node,
): Schema<T> {
  const original = narrow(zodJsonSchema(shape));
  return jsonSchema<T>(strictJsonSchema(original), {
    validate: (value) => {
      const parsed = schema.safeParse(restoreOptional(value, original));
      return parsed.success
        ? { success: true, value: parsed.data }
        : { success: false, error: parsed.error };
    },
  });
}

/**
 * What a provider with strict structured outputs would refuse in a schema, one line per
 * problem with its path; empty when the schema is strict-compatible.
 */
export function strictSchemaProblems(schema: unknown): string[] {
  if (!isNode(schema)) return ['$: not a schema'];
  const problems: string[] = [];
  if (!types(schema).includes('object') || schema.anyOf !== undefined) {
    problems.push('$: the root is not an object');
  }
  const walk = (node: unknown, path: string): void => {
    if (!isNode(node)) {
      problems.push(`${path}: not a schema`);
      return;
    }
    for (const key of REFUSED_KEYWORDS) {
      if (key in node && !(path === '$' && key === '$schema')) problems.push(`${path}: ${key}`);
    }
    if (typeof node.$ref === 'string') return;
    if (Array.isArray(node.anyOf)) {
      node.anyOf.forEach((branch, index) => walk(branch, `${path}|${index}`));
      return;
    }
    const nodeTypes = types(node);
    if (nodeTypes.length === 0) {
      problems.push(`${path}: no type`);
      return;
    }
    if (nodeTypes.includes('object')) {
      const properties = isNode(node.properties) ? node.properties : {};
      if (node.additionalProperties !== false) problems.push(`${path}: additionalProperties`);
      const required = new Set(Array.isArray(node.required) ? (node.required as string[]) : []);
      for (const [key, child] of Object.entries(properties)) {
        if (!required.has(key)) problems.push(`${path}.${key}: not required`);
        walk(child, `${path}.${key}`);
      }
    }
    if (nodeTypes.includes('array')) {
      if (!isNode(node.items)) problems.push(`${path}: items`);
      else walk(node.items, `${path}[]`);
    }
  };
  walk(schema, '$');
  for (const [name, child] of Object.entries(definitionsOf(schema))) walk(child, `#${name}`);
  return problems;
}
