// SPDX-License-Identifier: AGPL-3.0-only

// The tool registry: every tool the loaded modules declare on `defineModule({ tools })`, keyed by
// `ToolKey`. A key is a plain string (contracts check only its shape), so this registry is what
// makes it real: a skill's `config.tools` and a skill override's `toolApprovals` may name any
// key, and only keys found here ever reach a model. Built once per module list.
import { ToolEffect, ToolKey } from '@cophrase/contracts';
import { idSchema, type Id } from '@cophrase/ids';
import type { ModuleTool, ServerModule } from '@cophrase/server';

/** A declared tool with the module that declared it. */
export interface RegisteredTool extends ModuleTool {
  moduleId: string;
}

export class ToolRegistry {
  private readonly byKey: ReadonlyMap<string, RegisteredTool>;

  constructor(tools: readonly RegisteredTool[]) {
    const byKey = new Map<string, RegisteredTool>();
    for (const tool of tools) {
      if (!ToolKey.safeParse(tool.key).success) {
        throw new Error(`Tool key "${tool.key}" of module "${tool.moduleId}" is not a valid key`);
      }
      if (!ToolEffect.safeParse(tool.effect).success) {
        throw new Error(`Tool "${tool.key}" declares an unknown effect`);
      }
      const known = byKey.get(tool.key);
      if (known) {
        throw new Error(
          `Tool "${tool.key}" is declared by both "${known.moduleId}" and "${tool.moduleId}"`,
        );
      }
      byKey.set(tool.key, Object.freeze({ ...tool }));
    }
    this.byKey = byKey;
  }

  get(key: string): RegisteredTool | undefined {
    return this.byKey.get(key);
  }

  has(key: string): boolean {
    return this.byKey.has(key);
  }

  list(): RegisteredTool[] {
    return [...this.byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
  }

  /** The registered tools among `keys` (unknown keys are dropped), in the given order. */
  pick(keys: readonly string[] | 'none'): RegisteredTool[] {
    if (keys === 'none') return [];
    const seen = new Set<string>();
    const out: RegisteredTool[] = [];
    for (const key of keys) {
      const tool = this.byKey.get(key);
      if (!tool || seen.has(key)) continue;
      seen.add(key);
      out.push(tool);
    }
    return out;
  }
}

/** The registry of every tool `modules` declare (a key declared twice is a programming error). */
export function buildToolRegistry(modules: readonly ServerModule[]): ToolRegistry {
  return new ToolRegistry(
    modules.flatMap((module) =>
      (module.tools ?? []).map((tool) => ({ ...tool, moduleId: module.id })),
    ),
  );
}

const registries = new WeakMap<readonly ServerModule[], ToolRegistry>();

/** The registry of a server's module list (cached per list). */
export function registryOf(modules: readonly ServerModule[]): ToolRegistry {
  let registry = registries.get(modules);
  if (!registry) {
    registry = buildToolRegistry(modules);
    registries.set(modules, registry);
  }
  return registry;
}

const ThreadId = idSchema('thr');

/**
 * The threads a call acts on, from the tool's `threadOf` and the parsed input: unique, valid
 * thread ids. `[]` for a call on no thread; null when they cannot be told (a `threadOf` that
 * throws or returns something that is not a thread id), which the policy treats as the worst
 * case.
 */
export function threadsOfCall(
  tool: Pick<ModuleTool, 'threadOf'>,
  input: unknown,
): Id<'thr'>[] | null {
  if (!tool.threadOf) return [];
  let value: unknown;
  try {
    value = tool.threadOf(input);
  } catch {
    return null;
  }
  if (value === null || value === undefined) return [];
  const list = Array.isArray(value) ? (value as unknown[]) : [value];
  const out = new Set<Id<'thr'>>();
  for (const item of list) {
    const parsed = ThreadId.safeParse(item);
    if (!parsed.success) return null;
    out.add(parsed.data);
  }
  return [...out];
}
