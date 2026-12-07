// SPDX-License-Identifier: AGPL-3.0-only

// A tiny seeded generator for property tests (no property-testing dependency). Every property
// runs a fixed number of cases from a fixed seed, so failures reproduce; the failing case's
// seed and index are in the assertion message.

export interface Random {
  /** A float in [0, 1). */
  next(): number;
  /** An integer in [min, max]. */
  int(min: number, max: number): number;
  pick<T>(items: readonly T[]): T;
  bool(): boolean;
  /** A non-empty random subset, in the input order. */
  subset<T>(items: readonly T[]): T[];
}

/** mulberry32. */
export function seeded(seed: number): Random {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  return {
    next,
    int,
    pick: <T>(items: readonly T[]) => items[int(0, items.length - 1)] as T,
    bool: () => next() < 0.5,
    subset: <T>(items: readonly T[]) => {
      const chosen = items.filter(() => next() < 0.5);
      return chosen.length > 0 ? chosen : [items[int(0, items.length - 1)] as T];
    },
  };
}

/** Runs `property` for `runs` cases from `seed`, labelling failures with the case index. */
export function forAll(
  seed: number,
  runs: number,
  property: (random: Random, run: number) => void,
): void {
  const random = seeded(seed);
  for (let run = 0; run < runs; run += 1) {
    try {
      property(random, run);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Property failed (seed ${seed}, case ${run}): ${message}`, { cause: error });
    }
  }
}
