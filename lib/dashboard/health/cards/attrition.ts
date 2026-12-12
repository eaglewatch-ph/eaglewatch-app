// lib/dashboard/health/cards/attrition.ts
// Attrition Mix card compute module (§3.3).
// Classification: 'operations'.
//
// Source: employee_employment_episodes — rows with exit_reason IS NOT NULL
//         AND exit_reason != 'unknown_legacy' AND end_date >= 6 months ago.
// PostgREST can't GROUP BY, so we fetch the raw rows and bucket in JS.

import { subtractMonths, formatMonthLabel, bucketByMonth } from '../helpers'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import type { AttritionMixData, AttritionMonthBucket, AttritionExitReason } from '../types'
import type { SupabaseClient } from '@supabase/supabase-js'

const VALID_REASONS: AttritionExitReason[] = [
  'resigned', 'dismissed', 'backout', 'awol_permanent', 'deceased',
]

type EpisodeRow = {
  employee_id?: string | null
  end_date: string | null
  exit_reason: string | null
}

/** Pure helper — exported for unit tests.
 *  Builds 6 chronological monthly buckets from raw episode rows. */
export function buildAttritionMonths(
  rows: EpisodeRow[],
  today: string,
): AttritionMonthBucket[] {
  // Build the last 6 months in order (oldest first)
  const months: string[] = []
  for (let i = 5; i >= 0; i--) {
    months.push(subtractMonths(today, i))
  }

  // Filter to valid rows only (no unknown_legacy, no null exit_reason, no null end_date)
  const valid = rows.filter(r =>
    r.end_date &&
    r.exit_reason &&
    (VALID_REASONS as string[]).includes(r.exit_reason),
  )

  // One guard = one exit. The episodes table carries duplicate terminal closes
  // for a handful of guards (a bulk close-out that ran on two consecutive days
  // left the same stint closed twice, a day apart), and counting raw rows
  // reported those people as leaving twice. Keep the LATEST close per guard —
  // the same rule lib/experience/flow.ts:lostRows already applies — so the two
  // attrition surfaces can't disagree. Rows with no employee_id (older callers
  // that didn't select it) are left alone rather than collapsed together.
  const latestByGuard = new Map<string, EpisodeRow>()
  const deduped: EpisodeRow[] = []
  for (const r of valid) {
    if (!r.employee_id) { deduped.push(r); continue }
    const prev = latestByGuard.get(r.employee_id)
    if (prev == null || (r.end_date ?? '') > (prev.end_date ?? '')) {
      latestByGuard.set(r.employee_id, r)
    }
  }
  deduped.push(...latestByGuard.values())

  const byMonth = bucketByMonth(deduped)

  return months.map(month => {
    const monthRows = byMonth[month] ?? []
    const countReason = (reason: AttritionExitReason) =>
      monthRows.filter(r => r.exit_reason === reason).length

    return {
      month,
      label: formatMonthLabel(month),
      resigned:      countReason('resigned'),
      dismissed:     countReason('dismissed'),
      backout:       countReason('backout'),
      awol_permanent: countReason('awol_permanent'),
      deceased:      countReason('deceased'),
    }
  })
}

export async function computeAttrition(ctx: {
  supabase: SupabaseClient
  today: string
}): Promise<AttritionMixData> {
  // n=6 is intentionally one month wider than the 6-bucket display window —
  // the DB cutoff predates the oldest bucket; the extra month's rows are
  // dropped by buildAttritionMonths, which only maps the 6 display buckets.
  const sixMonthsAgo = subtractMonths(ctx.today, 6) + '-01'

  // fetchAllRows: exits can exceed PostgREST's 1000-row/request cap over 6
  // months on a ~11k workforce — page through rather than silently truncate.
  let rows: EpisodeRow[]
  try {
    rows = await fetchAllRows<EpisodeRow>(() =>
      (ctx.supabase as any)
        .from('employee_employment_episodes')
        .select('employee_id, end_date, exit_reason')
        .not('exit_reason', 'is', null)
        .neq('exit_reason', 'unknown_legacy')
        .gte('end_date', sixMonthsAgo)
        .order('end_date'),
    )
  } catch {
    return {
      unavailable: true,
      asOfMs: Date.now(),
      months: [],
      totalLast6Mo: 0,
    }
  }

  const months = buildAttritionMonths(rows, ctx.today)
  const totalLast6Mo = months.reduce(
    (s, m) => s + m.resigned + m.dismissed + m.backout + m.awol_permanent + m.deceased,
    0,
  )

  return { months, totalLast6Mo, asOfMs: Date.now() }
}
