// lib/dashboard/health/cards/uniforms.ts
// Uniform Releases detail card compute module (§5).
// Classification: 'materials'.
//
// Source: uniform_releases
// issued_by in the spec = created_by in the actual schema (FK → profiles(id)).
// The existing UniformReleasesPendingCard uses employees.latest_uniform_release — do NOT touch it.

import { UNIFORM_OVERDUE_DAYS, UNIFORM_ISSUED_WINDOW_DAYS } from '../helpers'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import type { UniformReleasesData, UniformReleaseItem } from '../types'
import type { SupabaseClient } from '@supabase/supabase-js'

type RawRow = {
  id: string
  employee_id: string
  item_name: string
  item_category: string | null
  quantity: number
  unit_value: number | null
  issued_at: string | null
  returned_at: string | null
}

/** Pure helper — exported for unit tests. */
export function isUniformOverdue(
  row: { issued_at: string | null; returned_at: string | null },
  today: string,
): boolean {
  if (row.returned_at) return false      // already returned
  if (!row.issued_at) return false       // no issue date
  const issuedMs = new Date(`${row.issued_at}T12:00:00Z`).getTime()
  const todayMs  = new Date(`${today}T12:00:00Z`).getTime()
  const days = (todayMs - issuedMs) / (24 * 60 * 60 * 1000)
  return days > UNIFORM_OVERDUE_DAYS
}

/** Pure helper — exported for unit tests. */
export function buildUniformStats(
  rows: RawRow[],
  today: string,
): Omit<UniformReleasesData, 'asOfMs' | 'unavailable'> {
  const ninetyDaysAgoMs = new Date(`${today}T12:00:00Z`).getTime() - UNIFORM_ISSUED_WINDOW_DAYS * 24 * 60 * 60 * 1000

  const issuedLast90d = rows.filter(r => {
    if (!r.issued_at) return false
    return new Date(`${r.issued_at}T12:00:00Z`).getTime() >= ninetyDaysAgoMs
  }).length

  const outstandingRows = rows.filter(r => !r.returned_at)
  const outstanding = outstandingRows.length

  const outstandingValue = outstandingRows.reduce((sum, r) => {
    if (r.unit_value == null) return sum
    return sum + r.quantity * r.unit_value
  }, 0)

  const overdueTotal = outstandingRows.filter(r => isUniformOverdue(r, today)).length

  // 5 most recent by issued_at DESC
  const sorted = [...rows]
    .filter(r => r.issued_at)
    .sort((a, b) => (b.issued_at! > a.issued_at! ? 1 : -1))
    .slice(0, 5)

  const recentItems: UniformReleaseItem[] = sorted.map(r => ({
    id: r.id,
    employee_id: r.employee_id,
    item_name: r.item_name,
    item_category: r.item_category,
    quantity: r.quantity,
    unit_value: r.unit_value,
    issued_at: r.issued_at!,
    returned_at: r.returned_at,
    isOverdue: isUniformOverdue(r, today),
    profileHref: `/dashboard/admin/human-resources/employees/${r.employee_id}?tab=uniform-releases`,
  }))

  return { issuedLast90d, outstanding, outstandingValue, overdueTotal, recentItems }
}

export async function computeUniforms(ctx: {
  supabase: SupabaseClient
  today: string
}): Promise<UniformReleasesData> {
  // Trailing 90d for issued + all outstanding (returned_at IS NULL), one OR
  // query filtered in JS. fetchAllRows — a .limit(2000) would be silently
  // clamped to PostgREST's db-max-rows (1000) anyway, undercounting outstanding.
  const ninetyDaysAgo = new Date(new Date(`${ctx.today}T12:00:00Z`).getTime() - UNIFORM_ISSUED_WINDOW_DAYS * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10)

  let rows: RawRow[]
  try {
    rows = await fetchAllRows<RawRow>(() =>
      (ctx.supabase as any)
        .from('uniform_releases')
        .select('id, employee_id, item_name, item_category, quantity, unit_value, issued_at, returned_at')
        .or(`issued_at.gte.${ninetyDaysAgo},returned_at.is.null`)
        .order('issued_at', { ascending: false }),
    )
  } catch {
    return {
      unavailable: true,
      asOfMs: Date.now(),
      issuedLast90d: 0,
      outstanding: 0,
      outstandingValue: 0,
      overdueTotal: 0,
      recentItems: [],
    }
  }

  const stats = buildUniformStats(rows, ctx.today)

  return { ...stats, asOfMs: Date.now() }
}
