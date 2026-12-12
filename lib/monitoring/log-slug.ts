// lib/monitoring/log-slug.ts
//
// scrubLog (lib/monitoring/scrub-log.ts) only emits a structured-arg string when it is token-shaped
// (/^[a-z0-9_.:-]{1,40}$/i). A human label ('branch guard slots'), a route path or an arrow
// ('delete->pending') is dropped whole, so log call sites pass these through a slug first. The input
// must still be a code-authored constant: a slug of a name is still a name.

const MAX = 40

/** 'branch guard slots' → 'branch-guard-slots'; 'delete->pending' → 'delete-to-pending'. */
export function logSlug(label: string): string {
  return label
    .replace(/->/g, ' to ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX)
    .replace(/-+$/, '')
}

/**
 * A route path as a slug: the last non-dynamic segments, dotted.
 * '/dashboard/admin/discipline-cases/export-pdf' → 'discipline-cases.export-pdf';
 * '/api/uir/[id]/pdf' → 'api.uir.pdf'.
 */
export function routeLogSlug(route: string): string {
  const segs = route.split('/').filter((s) => s && !s.startsWith('['))
  for (const n of [3, 2, 1]) {
    const joined = segs.slice(-n).map(logSlug).filter(Boolean).join('.')
    if (joined.length <= MAX) return joined
  }
  return logSlug(segs.slice(-1).join('')).slice(0, MAX)
}
