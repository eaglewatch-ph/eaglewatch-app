// app/dashboard/admin/deployment/expiring-files/overview/renewed-site-link.ts
//
// The small link under a renewed guard's detachment: "Expired documents at this site" -> that site's By detachment drill. Pure so the
// href and the drill's title can be tested.

/** Link text. Neutral on purpose: the site may have no expired document left (the one just renewed was its last). */
export const RENEWED_SITE_LINK_TEXT = 'Expired documents at this site'

/**
 * The link's href, built from the CURRENT query string (the Renewed table's own state and any cross-tab detachment / guard scope are kept):
 * only `sel` is set, and the hash lands on the By detachment section.
 */
export function renewedSiteHref(search: string, detachmentId: string): string {
  const params = new URLSearchParams(search)
  params.set('sel', detachmentId)
  return `?${params.toString()}#by-detachment`
}

/**
 * The drill panel's site name. A ranked row wins; a site that is NOT in the ranked rows (its last expired document was just renewed) uses
 * the name the server resolved for the deep-linked `?sel=`; only then the generic word.
 */
export function drillSiteName(
  rows: ReadonlyArray<{ detachmentId: string | null; detachmentName: string }>,
  selectedId: string,
  initialId: string | null,
  initialName: string | null | undefined,
): string {
  const ranked = rows.find((r) => r.detachmentId === selectedId)?.detachmentName
  if (ranked) return ranked
  if (initialName && selectedId === initialId) return initialName
  return 'Detachment'
}
