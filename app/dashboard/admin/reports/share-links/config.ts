// Client-safe shared config for the Share Links hub. Pure data + one pure
// helper — NO server imports (imported by both the server page and the
// 'use client' table). The normalized row DTO crosses the Server→Client
// boundary as plain data only (CLAUDE.md RSC serialization trap: no functions).

export type ShareKind = 'uir' | 'ci' | 'inspection'
export type ShareTab = ShareKind | 'settings'

/** One normalized row for the unified table. Every kind maps its own resource
 *  onto this shape server-side; the client renders columns off `SHARE_KIND_UI`. */
export type ShareLinkRow = {
  token: string
  status: 'active' | 'revoked' | 'expired'
  /** Primary identity label (uir_ref / incident_ref / inspection_ref). Null → fall back to primaryDateIso, then '(no ref)'. */
  primaryLabel: string | null
  /** ISO timestamp shown when there is no ref (Inspection DET rows). Client formats it (tz-safe). */
  primaryDateIso: string | null
  /** Detail link target for the primary cell, or null (Inspection has none). */
  primaryHref: string | null
  /** Sub-line under the primary cell (e.g. "incident_type · guard/SA name"). */
  primarySubtitle: string | null
  /** Inspection-only Kind column label (client / detachment). Null for UIR/CI. */
  kindLabel: string | null
  /** Inspection-only shape badge. Null for UIR/CI. */
  shape: 'sp' | 'det' | null
  location: string | null
  createdBy: string | null
  createdAt: string
  expiresAt: string
  lastSeenAt: string | null
}

/** The hub's 4 tabs (order = display order). */
export const SHARE_TABS: { key: ShareTab; label: string }[] = [
  { key: 'uir', label: 'UIR' },
  { key: 'ci', label: 'Critical Incidents' },
  { key: 'inspection', label: 'Inspections' },
  { key: 'settings', label: 'Settings' },
]

/** Per-kind presentational hints used by the server page (title/description)
 *  and the client table (column layout + copy). */
export const SHARE_KIND_UI: Record<ShareKind, {
  title: string
  description: string
  /** Header of the primary identity column. */
  primaryHeader: string
  /** Render the extra leading Kind column (Inspection only). */
  showKind: boolean
  /** Noun for the revoke confirm dialog ("this <noun>"). */
  revokeNoun: string
}> = {
  uir: {
    title: 'UIR Share Links',
    description: 'Public client links to incident reports. Revoke a link to kill its page immediately.',
    primaryHeader: 'Incident',
    showKind: false,
    revokeNoun: 'incident',
  },
  ci: {
    title: 'Critical Incident Share Links',
    description: 'Public client links to critical incident reports. Revoke a link to kill its page immediately.',
    primaryHeader: 'Incident',
    showKind: false,
    revokeNoun: 'incident',
  },
  inspection: {
    title: 'Inspection Share Links',
    description: 'Public client links to inspection reports. Revoke a link to kill its page immediately.',
    primaryHeader: 'Ref / Date',
    showKind: true,
    revokeNoun: 'inspection',
  },
}

/** Resolve a raw `?tab=` value to a valid tab, defaulting to 'uir'. */
export function normalizeShareTab(raw: string | string[] | undefined): ShareTab {
  const v = Array.isArray(raw) ? raw[0] : raw
  if (v === 'ci' || v === 'inspection' || v === 'settings' || v === 'uir') return v
  return 'uir'
}

/** Type guard: is a tab one of the three data kinds (not Settings)? */
export function isShareKind(tab: ShareTab): tab is ShareKind {
  return tab === 'uir' || tab === 'ci' || tab === 'inspection'
}
