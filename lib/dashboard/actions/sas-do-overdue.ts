// lib/dashboard/actions/sas-do-overdue.ts
'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import type { CardData } from '@/lib/dashboard/types'
import { SOUNDOFF_PATH } from '@/lib/soundoff/soundoff-inspection-routes'

// "SAs DO Overdue" — Security Assistants who have not filed a `day_off` status
// sound-off (`sa_soundoffs.status = 'day_off'`) in the last 7 days.
//
// SIMPLIFICATION (per plan §H6): the "true" intent is "consecutive days
// worked without a day-off", which would require day-by-day reconstruction
// of each SA's attendance ledger from `sa_soundoffs` (and possibly
// `sa_other_activities`). We use a simpler proxy here that matches what an
// SA actually controls — when they last self-filed a `day_off` sound-off —
// because that is the only canonical signal we currently have for "SA took
// their DO". The two definitions differ if an SA went on VL / sick leave
// / etc. without filing a `day_off` row; those cases will show up here as
// false positives. Acceptable for a dashboard card whose CTA is "go look
// at that SA's sound-off history" (the Sound-off tab, filtered to them via
// ?sa_id= — NOT the retired /sa-soundoff page, which listed only the
// viewer's own submissions and now redirects to the Sound-off tab).
//
// Threshold: > 7 days since last day_off (or never filed) → overdue.
// We bound the soundoff scan to the last 30 days for performance: any SA
// whose latest day_off is older than 30 days will appear with last_do = null
// (treated as "very overdue").
export async function getSasDoOverdueData(): Promise<CardData> {
  await requireAdmin()
  const supabase = await createClient()
  const today = getRequestTodayPHT()

  // Look back 30 days for the most recent `day_off` sound-off. SAs with no
  // hit in that window count as "very overdue" (last_do unknown). Anchor the
  // window to PHT midnight so the boundary stays stable across UTC vs PHT
  // wall-clock edges (matches the threshold the rest of this function uses).
  const LOOKBACK_DAYS = 30
  const windowStart = addDaysPHT(today, -LOOKBACK_DAYS)
  const lookbackIso = phtDayBoundsUtc(windowStart).gteUtc

  const [sasResult, soundoffsResult] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('employees')
      .select('id, full_name, first_name, last_name, status')
      .eq('employee_type', 'sa')
      .not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('sa_soundoffs')
      .select('sa_id, submitted_at')
      .eq('status', 'day_off')
      .gte('submitted_at', lookbackIso)
      .is('deleted_at', null)
      .order('submitted_at', { ascending: false }),
  ])

  if (sasResult.error)       throw new Error(`SAs DO overdue — employees fetch failed: ${sasResult.error.message}`)
  if (soundoffsResult.error) throw new Error(`SAs DO overdue — soundoffs fetch failed: ${soundoffsResult.error.message}`)

  type Sa = {
    id: string
    full_name: string | null
    first_name: string | null
    last_name: string | null
    status: string
  }
  type Soundoff = { sa_id: string; submitted_at: string }

  const sas = (sasResult.data ?? []) as Sa[]
  const soundoffs = (soundoffsResult.data ?? []) as Soundoff[]

  // Build map: sa_id → most-recent day_off submitted_at (first hit wins
  // because we ordered DESC).
  const lastDoBySa = new Map<string, string>()
  for (const s of soundoffs) {
    if (!lastDoBySa.has(s.sa_id)) lastDoBySa.set(s.sa_id, s.submitted_at)
  }

  // Compute days since last DO for each SA (in PHT date terms).
  const todayMs = new Date(`${today}T12:00:00Z`).getTime()
  type Row = {
    id: string
    name: string
    lastDo: string | null
    lastPht: string | null
    daysSince: number
  }
  const rows: Row[] = sas.map(sa => {
    const lastIso = lastDoBySa.get(sa.id) ?? null
    let daysSince: number
    let lastPht: string | null = null
    if (lastIso) {
      // Convert submitted_at → PHT date (same arithmetic as todayPHT).
      lastPht = new Date(new Date(lastIso).getTime() + 8 * 3600 * 1000)
        .toISOString().slice(0, 10)
      const lastMs = new Date(`${lastPht}T12:00:00Z`).getTime()
      daysSince = Math.max(0, Math.round((todayMs - lastMs) / (24 * 60 * 60 * 1000)))
    } else {
      daysSince = 30  // floor: ≥30, treated as "very overdue"
    }
    const name = sa.full_name
      || [sa.first_name, sa.last_name].filter(Boolean).join(' ')
      || 'Unnamed SA'
    return { id: sa.id, name, lastDo: lastIso, lastPht, daysSince }
  })

  const overdue = rows
    .filter(r => r.daysSince > 7)
    .sort((a, b) => b.daysSince - a.daysSince)

  const total = overdue.length
  const severity: CardData['severity'] =
    total >= 3 ? 'danger' :
    total >= 2 ? 'warn'   : 'ok'

  // Top 3 rows; rightLabel = days over threshold, severity scaled
  const items = overdue.slice(0, 3).map(r => {
    const over = r.daysSince - 7
    // Use the already-derived lastPht (PHT date string) so the label can't
    // drift one day from the days-since-last-DO calc that drove the row.
    const lastDoLabel = r.lastPht
      ? new Date(`${r.lastPht}T12:00:00Z`).toLocaleDateString('en-PH', {
          month: 'short', day: 'numeric', timeZone: 'UTC',
        })
      : '>30d ago'
    return {
      id: r.id,
      name: r.name,
      subText: `last DO ${lastDoLabel}`,
      rightLabel: `${r.daysSince}d`,
      rightSeverity: (over >= 5 ? 'danger' : 'warn') as CardData['severity'],
      href: `${SOUNDOFF_PATH}?sa_id=${r.id}`,
    }
  })

  return {
    heroNum: total,
    severity,
    items,
    asOfMs: Date.now(),
    viewAllHref: SOUNDOFF_PATH,
    emptyMessage: 'No SAs past the 7-day day-off threshold.',
  }
}
