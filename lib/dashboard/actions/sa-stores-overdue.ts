// lib/dashboard/actions/sa-stores-overdue.ts
'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { INSPECTION_LIST_PATH } from '@/lib/soundoff/soundoff-inspection-routes'
import type { CardData } from '@/lib/dashboard/types'

// "SA Stores Overdue for Inspection" — stores that the SA inspection feature
// actually covers (McDonalds + Planet Sports single-post detachments) whose
// most-recent inspection is older than 14 days (or who have never been
// inspected).
//
// Scope mirrors the SA inspection pages:
//   /dashboard/reports/securityassistant/soundoff/inspection/mcdonalds
//   /dashboard/reports/securityassistant/soundoff/inspection/planet-sports
// Both pages filter `detachments` on `status='single_post'` + `client_id`.
// Non-single-post detachments (sa_inspections_det) are a separate generic
// flow and were incorrectly inflating the count before — those are NOT
// SA-managed stores, so they should never appear here.
//
// "Most-recent inspection" is the VISIT, not the filing: the SP tables' generated `inspected_at` (visit start for a dated row,
// submitted_at for a legacy row), the same instant SA payroll credits. A visit made last week but filed today does not make
// the store look freshly inspected. The lookback below filters on the same column.
//
// SIMPLIFICATION (per plan §H7): the threshold is the 14-day cadence quoted
// in the spec. We bound the lookback to 60 days when fetching most-recent
// inspections so the query stays cheap; any detachment with no hit in that
// window is treated as "never inspected" (will surface with very high days
// overdue).
//
// The PS-specific tables (sa_inspections_planet_sports_sp) clone the SP
// schema; their rows ARE NOT in the base sa_inspections_sp table anymore
// (migration 20260508120000 moved them out). Including them keeps Planet
// Sports detachments accurate.
const SA_INSPECTION_CLIENTS = ['McDonalds', 'Planet Sports'] as const

export async function getSaStoresOverdueData(): Promise<CardData> {
  await requireAdmin()
  const supabase = await createClient()
  const today = getRequestTodayPHT()
  const todayMs = new Date(`${today}T12:00:00Z`).getTime()

  // 60-day lookback for "most recent inspection". Anchor the window to PHT
  // midnight so the boundary matches the PHT-based 14-day threshold below.
  const LOOKBACK_DAYS = 60
  const windowStart = addDaysPHT(today, -LOOKBACK_DAYS)
  const lookbackIso = phtDayBoundsUtc(windowStart).gteUtc

  // Resolve the SA-inspection client ids first so the detachments query can
  // filter on client_id directly (avoids fetching 600+ unrelated rows).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const clientsResult = await (supabase as any)
    .from('clients')
    .select('id, name')
    .in('name', [...SA_INSPECTION_CLIENTS])
  if (clientsResult.error) {
    throw new Error(`SA stores overdue — clients fetch failed: ${clientsResult.error.message}`)
  }
  type ClientRow = { id: string; name: string }
  const clientIds = ((clientsResult.data ?? []) as ClientRow[]).map((c) => c.id)
  if (clientIds.length === 0) {
    // No SA-inspection clients configured — return empty-state, no overdue.
    return {
      heroNum: 0,
      severity: 'ok',
      items: [],
      asOfMs: Date.now(),
      viewAllHref: INSPECTION_LIST_PATH.mcdo,
      emptyMessage: 'No SA-inspection clients configured.',
    }
  }

  const [detsResult, spResult, psSpResult] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('detachments')
      .select('id, name, status, client_id, clients!client_id(name)')
      .in('status', [...DETACHMENT_ACTIVE_STATUSES])
      .eq('status', 'single_post')  // SA inspection covers single-post only
      // wide-scope-ok: the SA's own clients (1-2)
      .in('client_id', clientIds),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('sa_inspections_sp')
      .select('store_id, inspected_at')
      .gte('inspected_at', lookbackIso)
      .is('deleted_at', null),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('sa_inspections_planet_sports_sp')
      .select('store_id, inspected_at')
      .gte('inspected_at', lookbackIso)
      .is('deleted_at', null),
  ])

  if (detsResult.error)   throw new Error(`SA stores overdue — detachments fetch failed: ${detsResult.error.message}`)
  if (spResult.error)     throw new Error(`SA stores overdue — sa_inspections_sp fetch failed: ${spResult.error.message}`)
  if (psSpResult.error)   throw new Error(`SA stores overdue — PS sp fetch failed: ${psSpResult.error.message}`)

  type Det = {
    id: string
    name: string
    status: string
    client_id: string | null
    clients: { name: string } | null
  }
  type SpRow = { store_id: string | null; inspected_at: string }

  const dets = (detsResult.data ?? []) as Det[]
  const detIds = new Set(dets.map((d) => d.id))

  // Most-recent inspected_at per detachment_id, across both SP
  // tables. Restrict to detachments in our scope so a stray inspection for
  // a non-scoped store can't accidentally rescue a different row.
  const lastByDet = new Map<string, string>()
  const consume = (rows: SpRow[]) => {
    for (const r of rows) {
      if (!r.store_id) continue
      if (!detIds.has(r.store_id)) continue
      const cur = lastByDet.get(r.store_id)
      if (!cur || Date.parse(r.inspected_at) > Date.parse(cur)) lastByDet.set(r.store_id, r.inspected_at)
    }
  }
  consume((spResult.data ?? []) as SpRow[])
  consume((psSpResult.data ?? []) as SpRow[])

  type Overdue = {
    id: string
    name: string
    clientName: string
    lastDate: string | null  // YYYY-MM-DD in PHT, null = never
    daysOverdue: number
  }

  const overdue: Overdue[] = []
  for (const det of dets) {
    const lastIso = lastByDet.get(det.id) ?? null
    let daysSince: number
    let lastPht: string | null = null
    if (lastIso) {
      lastPht = new Date(new Date(lastIso).getTime() + 8 * 3600 * 1000)
        .toISOString().slice(0, 10)
      const lastMs = new Date(`${lastPht}T12:00:00Z`).getTime()
      daysSince = Math.max(0, Math.round((todayMs - lastMs) / (24 * 60 * 60 * 1000)))
    } else {
      // No inspection in the 60-day window. Treat as "never inspected" with
      // floor value 60 — sorts to the top reliably.
      daysSince = 60
    }
    const daysOver = daysSince - 14
    if (daysOver > 0) {
      overdue.push({
        id: det.id,
        name: det.name,
        clientName: det.clients?.name ?? '—',
        lastDate: lastPht,
        daysOverdue: daysOver,
      })
    }
  }
  overdue.sort((a, b) => b.daysOverdue - a.daysOverdue)

  const total = overdue.length
  const severity: CardData['severity'] =
    total >= 5 ? 'danger' :
    total >= 3 ? 'warn'   : 'ok'

  // Top 3 rows. rightLabel = +N (days over). rightSeverity scales.
  // Deep-link to the client-specific inspection dashboard, not the legacy
  // generic /det page (which is for non-SA-managed detachments).
  const inspectionHrefFor = (clientName: string) =>
    clientName === 'Planet Sports'
      ? INSPECTION_LIST_PATH.planet_sports
      : INSPECTION_LIST_PATH.mcdo

  const items = overdue.slice(0, 3).map(o => {
    const lastLabel = o.lastDate
      ? new Date(`${o.lastDate}T12:00:00Z`).toLocaleDateString('en-PH', {
          month: 'short', day: 'numeric', timeZone: 'UTC',
        })
      : 'never inspected'
    return {
      id: o.id,
      name: o.name,
      subText: `${o.clientName} · last: ${lastLabel}`,
      rightLabel: `+${o.daysOverdue}d`,
      rightSeverity: (o.daysOverdue >= 14 ? 'danger' : 'warn') as CardData['severity'],
      href: inspectionHrefFor(o.clientName),
    }
  })

  return {
    heroNum: total,
    severity,
    items,
    asOfMs: Date.now(),
    viewAllHref: INSPECTION_LIST_PATH.mcdo,
    emptyMessage: 'All SA-managed stores inspected within 14 days.',
  }
}
