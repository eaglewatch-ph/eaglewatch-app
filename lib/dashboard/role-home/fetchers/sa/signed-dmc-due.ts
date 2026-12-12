// lib/dashboard/role-home/fetchers/sa/signed-dmc-due.ts
// SA home card "Signed DMCs due" (#3243): the store-periods of the SA's own stores whose signed payroll DMC is still missing, with how many are past
// their due date and the earliest due date. Same list and rules as the admin Unsigned DMC tab (loadUnsignedDmc), so the two cannot disagree.
//
// Scope: the SA's stores come from the SESSION rpc dmc_viewer_detachment_ids {p_for_write: true} (the same write set the SA DMC list intersects), and only
// then is the list loaded with the SERVICE-ROLE client, narrowed to exactly those ids (loadUnsignedDmc's storeIds). Why not the session client: the loader
// reads clients, every detachment of a DMC client, the closure history and detachment_supervisors, which an SA's session is not meant to read for stores
// outside its scope; widening those policies for one card is not worth it. The admin client never decides WHICH stores: an rpc that fails or returns
// anything but an array is "unavailable", never an empty scope.
import 'server-only'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadUnsignedDmc } from '@/lib/dmc/unsigned-dmc'
import { SA_DMC_CLIENT_NAMES } from '@/lib/dmc/sa-dmc-state'
import type { UnsignedDmcRow } from '@/lib/dmc/unsigned-dmc-fold'

export type SaSignedDmcDueClient = {
  clientName: string
  count: number
  /** The SA DMC list of that client on its oldest owed period; null for a client without an SA DMC page. */
  href: string | null
}

export type SaSignedDmcDueReady = {
  unavailable?: false
  /** Owed store-periods (a store with two missing periods counts twice). */
  count: number
  /** ...of which past their due date. */
  overdueCount: number
  /** Earliest due date among the owed store-periods (an overdue one when any), null when none has a date. */
  nearestDueDate: string | null
  clients: SaSignedDmcDueClient[]
}

/** A failed read is unknown, never "0 due": the card says so. One frozen instance, like the payroll card's. */
export type SaSignedDmcDueUnavailable = { unavailable: true }
export type SaSignedDmcDue = SaSignedDmcDueReady | SaSignedDmcDueUnavailable

const UNAVAILABLE: Readonly<SaSignedDmcDueUnavailable> = Object.freeze({ unavailable: true as const })

const SLUG_BY_CLIENT = Object.fromEntries(Object.entries(SA_DMC_CLIENT_NAMES).map(([slug, name]) => [name, slug])) as Record<string, string>

/** Pure: the card numbers from the fold rows (rows arrive sorted overdue-first, then by due date, so the first row of a client is its oldest owed). */
export function summarizeSignedDmcDue(rows: readonly UnsignedDmcRow[]): SaSignedDmcDueReady {
  const dues = rows.map((r) => r.dueDate).filter((d): d is string => d !== null).sort()
  const byClient = new Map<string, { count: number; oldest: UnsignedDmcRow }>()
  for (const r of rows) {
    const cur = byClient.get(r.clientName)
    if (cur) cur.count++
    else byClient.set(r.clientName, { count: 1, oldest: r })
  }
  return {
    count: rows.length,
    overdueCount: rows.filter((r) => r.overdue).length,
    nearestDueDate: dues[0] ?? null,
    clients: [...byClient].map(([clientName, { count, oldest }]) => {
      const slug = SLUG_BY_CLIENT[clientName]
      return {
        clientName, count,
        href: slug ? `/dashboard/reports/securityassistant/${slug}/dtr/dmc?${new URLSearchParams({ periodStart: oldest.periodStart, periodEnd: oldest.periodEnd }).toString()}` : null,
      }
    }),
  }
}

export async function getSaSignedDmcDue(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  opts: { today?: string; admin?: unknown; preview?: boolean } = {},
): Promise<SaSignedDmcDue> {
  // `preview` = an admin-tier viewer (admin preview ?as=, or a login that is both admin-tier and SA): the scope rpc answers for the VIEWER and returns an
  // empty write scope for any admin-tier caller, which would read as a real "All signed". There is no preview-scoped variant, so the card is unavailable, never a zero.
  if (opts.preview) return UNAVAILABLE
  try {
    const { data: own, error, status } = await supabase.rpc('dmc_viewer_detachment_ids', { p_for_write: true })
    if (error || status === 0 || !Array.isArray(own)) return UNAVAILABLE
    if (own.length === 0) return { count: 0, overdueCount: 0, nearestDueDate: null, clients: [] }
    const admin = opts.admin ?? (hasAdminClient() ? createAdminClient() : null)
    if (!admin) return UNAVAILABLE
    const { rows } = await loadUnsignedDmc(admin, opts.today ?? getRequestTodayPHT(), { storeIds: own as string[] })
    // Only closed periods can take a signed copy (the SA DMC list's rule); an open period is not something the SA can act on yet.
    return summarizeSignedDmcDue(rows.filter((r) => r.status !== 'period_open'))
  } catch {
    return UNAVAILABLE
  }
}
