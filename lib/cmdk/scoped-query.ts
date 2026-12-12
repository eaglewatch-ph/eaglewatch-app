// lib/cmdk/scoped-query.ts — optional leading keyword that re-targets the
// palette's detachment search at one per-site page:
//   bio inoza → that site's Biometrics Audit uploads
//   dar inoza → that site's DAR for today
//   dmc inoza → that site's DMC documents
// A scope is offered only when the viewer's palette lists its page (the palette
// page list is already RBAC-filtered), so it never links somewhere they can't open.

import { BIOMETRICS_AUDIT_PATH, biometricsForDetachmentHref, isDetachmentId } from '@/lib/manhour/biometrics-links'

export type PaletteScope = 'biometrics' | 'dar' | 'dmc'

export type PaletteScopeDef = {
  scope: PaletteScope
  /** Leading words that select this scope (lowercase). */
  keywords: string[]
  /** Group heading and result meta prefix. */
  label: string
  /** The page whose presence in the viewer's palette gates this scope. */
  gateHref: string
  /** Per-detachment destination, or null for a key that is not a detachment id. */
  hrefFor: (detachmentId: string) => string | null
}

export const PALETTE_SCOPES: PaletteScopeDef[] = [
  {
    scope: 'biometrics',
    keywords: ['bio', 'biometric', 'biometrics'],
    label: 'Biometric uploads',
    gateHref: BIOMETRICS_AUDIT_PATH,
    hrefFor: biometricsForDetachmentHref,
  },
  {
    scope: 'dar',
    keywords: ['dar'],
    label: "Today's DAR",
    gateHref: '/dashboard/admin/manhour/dar',
    // /dar/[detachment_id] redirects to that site's DAR for today (PHT).
    hrefFor: (id) => (isDetachmentId(id) ? `/dashboard/admin/manhour/dar/${id}` : null),
  },
  {
    scope: 'dmc',
    keywords: ['dmc'],
    label: 'DMC documents',
    gateHref: '/dashboard/admin/manhour/dmc',
    hrefFor: (id) => (isDetachmentId(id) ? `/dashboard/admin/manhour/dmc?det=${encodeURIComponent(id)}` : null),
  },
]

/** Scopes this viewer may use, given their (RBAC-filtered) palette page hrefs. */
export function scopesForPages(pageHrefs: ReadonlyArray<string>): PaletteScopeDef[] {
  const have = new Set(pageHrefs)
  return PALETTE_SCOPES.filter((s) => have.has(s.gateHref))
}

/** `<keyword> <site>` → that scope + the site term; anything else → no scope.
 *  A bare keyword (no site yet) is not a scope, so "dar" still finds the page. */
export function parseScopedQuery(
  input: string,
  scopes: ReadonlyArray<PaletteScopeDef> = PALETTE_SCOPES,
): { scope: PaletteScopeDef | null; term: string } {
  const m = input.match(/^\s*(\S+)\s+(\S.*)$/)
  if (m) {
    const word = m[1].toLowerCase()
    const scope = scopes.find((s) => s.keywords.includes(word))
    if (scope) return { scope, term: m[2].trim() }
  }
  return { scope: null, term: input.trim() }
}
