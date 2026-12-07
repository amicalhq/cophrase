// SPDX-License-Identifier: AGPL-3.0-only

// A small fuzzy matcher for the command palette: every query character must appear in order;
// matches at word starts and in runs score higher.

/** A score in (0, 1] when `query` matches `text`, otherwise 0. An empty query matches all. */
export function fuzzyScore(query: string, text: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = text.toLowerCase();
  if (t === q) return 1;
  if (t.startsWith(q)) return 0.95;
  const word = t.indexOf(` ${q}`);
  if (word >= 0) return 0.9;
  let score = 0;
  let at = -1;
  let run = 0;
  for (const ch of q) {
    if (ch === ' ') continue;
    const next = t.indexOf(ch, at + 1);
    if (next < 0) return 0;
    const wordStart = next === 0 || /[\s\-_/.]/.test(t[next - 1]!);
    run = next === at + 1 ? run + 1 : 0;
    score += 1 + (wordStart ? 2 : 0) + run;
    at = next;
  }
  const max = q.replace(/\s/g, '').length * 4;
  return Math.min(0.85, (score / max) * 0.85);
}

/** The best score of `query` against a label and its keywords (keywords weigh a bit less). */
export function fuzzyScoreAll(
  query: string,
  label: string,
  keywords: readonly string[] = [],
): number {
  let best = fuzzyScore(query, label);
  for (const keyword of keywords) best = Math.max(best, fuzzyScore(query, keyword) * 0.9);
  return best;
}

/** Items that match `query`, best first; ties keep their order. */
export function fuzzyFilter<T>(
  items: readonly T[],
  query: string,
  text: (item: T) => { label: string; keywords?: readonly string[] | undefined },
): T[] {
  if (!query.trim()) return [...items];
  return items
    .map((item, index) => {
      const { label, keywords } = text(item);
      return { item, index, score: fuzzyScoreAll(query, label, keywords) };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.item);
}
