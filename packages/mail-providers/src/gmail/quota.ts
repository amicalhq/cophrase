// SPDX-License-Identifier: AGPL-3.0-only

// Gmail API quota units per request, from Gmail's published per-method costs. Gmail enforces
// a per-user limit on the units spent within a moving minute (its `quota_limit` name for it is
// `totalQueryCostPerMinutePerUser`); every part of an HTTP batch counts as its own request.

/** The user part of a Gmail API URL path: below `users/me/` (no query). */
export function gmailRequestPath(urlOrPath: string): string {
  const pathname = urlOrPath.includes('://') ? new URL(urlOrPath).pathname : urlOrPath;
  const marker = '/users/me/';
  const at = pathname.indexOf(marker);
  return (at >= 0 ? pathname.slice(at + marker.length) : pathname).replace(/^\/+/, '');
}

/** Quota units Gmail charges for one request; `path` is below `users/me/`. */
export function gmailQuotaUnits(method: string, path: string): number {
  const verb = method.toUpperCase();
  const segments = path.split('/').filter(Boolean);
  const [resource, id, action] = segments;
  if (resource === undefined || resource === 'profile') return 1;
  if (resource === 'labels' || resource === 'settings') return 1;
  if (resource === 'history') return 2;
  if (resource === 'watch') return 100;
  if (resource === 'stop') return 50;
  if (resource === 'drafts') {
    if (id === 'send') return 100;
    if (verb === 'POST') return 10;
    if (verb === 'PUT') return 15;
    if (verb === 'DELETE') return 10;
    return 5;
  }
  if (resource === 'threads') {
    if (verb === 'DELETE') return 20;
    return 10;
  }
  if (resource === 'messages') {
    if (id === 'send') return 100;
    if (id === 'batchModify' || id === 'batchDelete') return 50;
    if (id === 'import' || (id === undefined && verb === 'POST')) return 25;
    if (verb === 'DELETE' && action === undefined) return 10;
    return 5;
  }
  return 5;
}
