// SPDX-License-Identifier: AGPL-3.0-only

// Contact suggestions across workspaces: the From workspace is asked first (its people rank
// first), then the others; an address appears once. With one workspace, one request as before.
import { suggestContacts } from '@cophrase/client';
import type { ContactSuggestion } from '@cophrase/contracts';
import { serverConnection } from '../api.ts';
import { isMultiWorkspace, workspaceSet } from '../workspace/set.ts';

export async function suggestContactsAcross(
  q: string,
  limit: number,
  fromWorkspace?: string,
): Promise<ContactSuggestion[]> {
  if (!isMultiWorkspace()) return suggestContacts(serverConnection().api, q, limit);
  const entries = [...workspaceSet().entries()].sort(
    (a, b) =>
      Number(b.organizationId === fromWorkspace) - Number(a.organizationId === fromWorkspace),
  );
  const answers = await Promise.all(
    entries.map((entry) => suggestContacts(entry.api, q, limit).catch(() => [])),
  );
  const seen = new Set<string>();
  const out: ContactSuggestion[] = [];
  for (const list of answers) {
    for (const suggestion of list) {
      const key = suggestion.address.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(suggestion);
      if (out.length >= limit) return out;
    }
  }
  return out;
}
