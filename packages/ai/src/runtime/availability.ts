// SPDX-License-Identifier: AGPL-3.0-only

// Whether work on specific mail (labelling, automations, a summary, a reply draft) can run for a
// user in a workspace: it runs in the mail's own workspace, on a provider source available there
// or a provider the user may use there (their own key, or the workspace's own provider). With
// neither, the feature is off for that mail with reason `no_provider`.
import { organizationScope, type Executor, type ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { and, inArray, ne } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import { usableProviders } from '../providers/repository.ts';
import { aiProviders } from '../schema.ts';
import { loadAiSettings, tierCandidates } from './settings.ts';

export type MailWorkAvailability =
  { available: true } | { available: false; reason: 'no_provider' };

/** `db`: where to read (default the module's database; capabilities pass the request's). */
export async function mailWorkAvailability(
  deps: AiDeps,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  executor?: Executor,
): Promise<MailWorkAvailability> {
  const off = { available: false, reason: 'no_provider' } as const;
  if (!deps.adapters) return off;
  const db = executor ?? deps.database();
  for (const source of deps.options.providerSources ?? []) {
    if (await source.available(db, ctx.organizationId)) return { available: true };
  }
  const settings = await loadAiSettings(db, ctx);
  const ids = [...new Set(tierCandidates(settings.ai, 'fast').map((ref) => ref.providerId))];
  if (ids.length === 0) return off;
  const rows = await db
    .select({ id: aiProviders.id })
    .from(aiProviders)
    .where(
      organizationScope(ctx).where(
        aiProviders,
        and(
          usableProviders(ctx),
          inArray(aiProviders.id, ids),
          ne(aiProviders.ownerType, 'source'),
        ),
      ),
    );
  return rows.length > 0 ? { available: true } : off;
}
