// Planted for scripts/check-legacy-paths.mjs anti-blindness — must report exactly 6.
// Excluded from the guard's own scan by name (FIXTURE constant); every other
// static guard's scan is unaffected because these are plain string constants
// naming no column, no timestamp format call, and no Supabase filter.
export const a = '/dashboard/admin/daily-reports'
export const b = '/dashboard/admin/clients/post-proposals?det=x'
export const c = '/dashboard/supervisors-portal/daily-reports' // different route — must NOT match
export const d = '/dashboard/reports/securityassistant/mcdonalds/inspection'
export const e = '/dashboard/reports/securityassistant/planet-sports/inspection?x=1'
export const f = '/dashboard/reports/securityassistant/planet-sports/inspection/det'
export const g = '/dashboard/reports/securityassistant/mcdonalds/inspection/new' // detail/new page — must NOT match
export const h = '/dashboard/reports/sa-soundoff/new'
export const i = '/dashboard/reports/sa-soundoffs' // a different segment — must NOT match
