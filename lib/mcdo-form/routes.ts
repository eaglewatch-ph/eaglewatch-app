// Where the McDo UIR Stats screens live. Admins get every view as a tab of the admin page; the SA address keeps a read-only
// view of Progress, Held and Franchise (what the session row policy admits) (spec: the SA pages redirect an admin who can see the reports-admin section to the tabs).
// Plain strings and pure helpers: safe in server and client components.

export const MCDO_ADMIN_BASE = '/dashboard/admin/mcdo-uir-stats'
export const MCDO_ADMIN_PATHS = {
  overview: MCDO_ADMIN_BASE,
  progress: `${MCDO_ADMIN_BASE}/progress`,
  held: `${MCDO_ADMIN_BASE}/held`,
  franchise: `${MCDO_ADMIN_BASE}/franchise`,
  settings: `${MCDO_ADMIN_BASE}/settings`,
  alerts: `${MCDO_ADMIN_BASE}/alerts`,
} as const

export const MCDO_SA_PATHS = {
  progress: '/dashboard/reports/securityassistant/uir/mcdo',
  held: '/dashboard/reports/securityassistant/uir/mcdo/held',
  franchise: '/dashboard/reports/securityassistant/uir/mcdo/franchise',
} as const

/** `basePath?a=b&page=n`: empty params are dropped and page 1 is the bare path, so a pager link is stable and shareable. */
export function pagerHref(basePath: string, params: Record<string, string | null | undefined>, page: number): string {
  const sp = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) if (value) sp.set(key, value)
  if (page > 1) sp.set('page', String(page))
  const qs = sp.toString()
  return qs ? `${basePath}?${qs}` : basePath
}

/** A link into the held list on the route the viewer is on (`basePath` is the admin tab or the SA page), keeping the reason filter. */
export const heldHref = (basePath: string, reason: string | null, page = 1): string => pagerHref(basePath, { reason }, page)

/** A 1-based page number from a raw `?page=` value; anything else is page 1. */
export function parsePageParam(raw: string | string[] | undefined): number {
  const n = Number(typeof raw === 'string' ? raw : '1')
  return Number.isInteger(n) && n >= 1 ? n : 1
}
