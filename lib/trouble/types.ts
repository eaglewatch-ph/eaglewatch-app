// Shared pure core for the map "Trouble" layer (PR9). No DB, no React — both
// the MapLibre showcase map and (PR9b) the Leaflet ops-map lens consume these.

export type TroubleCategory =
  | 'critical' | 'biometric' | 'discipline'
  | 'awol_unverified' | 'awol' | 'awol_notice_sent'

/** Display + chip order. AWOL family last, in lifecycle order. */
export const TROUBLE_CATEGORIES: readonly TroubleCategory[] = [
  'critical', 'biometric', 'discipline',
  'awol_unverified', 'awol', 'awol_notice_sent',
] as const

export const CATEGORY_LABELS: Record<TroubleCategory, string> = {
  critical: 'Critical Incident',
  biometric: 'Biometrics Violation',
  discipline: 'Discipline Case',
  awol_unverified: 'AWOL Unverified',
  awol: 'AWOL',
  awol_notice_sent: 'AWOL Notice Sent',
}

/** Theme-independent semantic colors (meaning, not skin). AWOL = pink family. */
export const CATEGORY_COLORS: Record<TroubleCategory, string> = {
  critical: '#ef4444',
  biometric: '#f59e0b',
  discipline: '#a78bfa',
  awol_unverified: '#f9a8d4',
  awol: '#ec4899',
  awol_notice_sent: '#be185d',
}

/** RBAC section that gates each category (lib/admin-rbac/sections.ts keys). */
export const CATEGORY_SECTION: Record<TroubleCategory, 'deployment' | 'manhour' | 'discipline'> = {
  critical: 'deployment',
  biometric: 'manhour',
  discipline: 'discipline',
  awol_unverified: 'deployment',
  awol: 'deployment',
  awol_notice_sent: 'deployment',
}

/** Severity weighting (extra c). Weighted total drives bubble size + dominant. */
export type CategoryWeights = Record<TroubleCategory, number>
export const CATEGORY_WEIGHTS_DEFAULT: CategoryWeights = {
  critical: 3,
  awol: 2,
  awol_notice_sent: 2,
  awol_unverified: 1,
  biometric: 1,
  discipline: 1,
}

export type TroubleMode = 'window' | 'cumulative'
export type TroubleStepUnit = 'week' | 'month'

export type TroubleEvent = {
  id: string
  category: TroubleCategory
  detachmentId: string | null
  lat: number | null   // own coords (critical incidents only); else null
  lng: number | null
  date: string         // 'YYYY-MM-DD' PHT calendar day
  resolved?: boolean | null // critical incidents: is_resolved (filter d)
}

export type TroubleSite = {
  detachmentId: string
  name: string
  lat: number
  lng: number
  byCategory: Record<TroubleCategory, number>
  total: number     // weighted (per active weights)
  rawTotal: number  // unweighted (honest count)
  dominant: TroubleCategory
}

/** Index built from the showcase pins for coord/name resolution. */
export type TroublePinInfo = { name: string; lat: number; lng: number }
export type TroublePinIndex = Map<string, TroublePinInfo>

/** Per-category RBAC visibility flags (pure type — lives here so client
 *  components can import it without touching the server-only reader). */
export type TroubleAccess = { deployment: boolean; manhour: boolean; discipline: boolean }
