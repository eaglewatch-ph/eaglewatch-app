// lib/cmdk/pinned-value.ts
//
// Pinned-site rows carry the cmdk value `pinned-<site id>` (distinct from the
// same site's Recent row). The "+N more" row is `pinned-view-all`: a link, not
// a site. This is the one place that tells them apart.

const PINNED_VALUE_PREFIX = 'pinned-'
const VIEW_ALL_VALUE = 'pinned-view-all'

export function pinnedValue(id: string): string {
  return `${PINNED_VALUE_PREFIX}${id}`
}

/** The site id behind a highlighted cmdk value, or null for any other row. */
export function pinnedIdFromValue(value: string | null | undefined): string | null {
  if (!value || value === VIEW_ALL_VALUE || !value.startsWith(PINNED_VALUE_PREFIX)) return null
  const id = value.slice(PINNED_VALUE_PREFIX.length)
  return id.length > 0 ? id : null
}
