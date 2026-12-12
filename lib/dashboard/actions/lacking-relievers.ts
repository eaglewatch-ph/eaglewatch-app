// lib/dashboard/actions/lacking-relievers.ts
'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { SNAPSHOT_POOL_SELECT } from '@/lib/demand/snapshot-read'
import { lackingRelieverRows, type LackingDetInfo, type LackingRatioMode, type LackingSnapRow } from '@/lib/dashboard/lacking-reliever-rows'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import type { CardData } from '@/lib/dashboard/types'

// "Lacking Relievers" — per-POOL shortfall of relievers (spec §4). A pool is a main detachment plus its live
// sub-detachments (or one unlinked detachment); the snapshot's stamped row of the MAIN carries the pool's weekly
// basis, a stamped sub row carries none and is skipped. The math is the pure `lackingRelieverRows`
// (lib/dashboard/lacking-reliever-rows.ts — a 'use server' file may export only async functions):
//
//   required = max(0, floor(weekly reliever demand))   — floored ONCE at the displayed unit, never Math.ceil
//   lacking  = max(0, required − cushion)              — cushion = today's on-duty surplus over the pool's need
//
// Three modes:
//   'default' — each pool's own (the main's) masterlist ratio.
//   4 | 6     — the same weekly basis re-run at a fixed ratio ("what if we standardised everything to 4:1?").
// A LEGACY snapshot row (written before the first pooled snapshot) keeps the legacy per-detachment reading, floored.
// Hero = SUM of all positive per-pool gaps (not just the top 10).
export type RelieverRatioMode = LackingRatioMode

export type LackingRelieversResponse = {
  // Echoed back so the caller can guard against a stale fetch overwriting
  // current data when the user rapidly switches tabs.
  ratioMode: RelieverRatioMode
  card: CardData
}

type DetRow = {
  id: string
  name: string
  reliever_ratio: string | null
  clients: { name: string | null } | Array<{ name: string | null }> | null
}

export async function getLackingRelieversData(
  ratioMode: RelieverRatioMode = 'default',
): Promise<LackingRelieversResponse> {
  await requireAdmin()
  const supabase = await createClient()
  const today = getRequestTodayPHT()

  // Both reads are paged: one snapshot row and one detachment row per active detachment.
  const [snaps, detRows] = await Promise.all([
    fetchAllRows<LackingSnapRow>(() =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('demand_snapshots')
        .select('detachment_id, required_relievers_count, actual_reliever, regular_ds_count, regular_ns_count, augment_ds_count, augment_ns_count, on_duty_count, gd_dow_reductions:gd_weekly_reduction, ' + SNAPSHOT_POOL_SELECT)
        .eq('snapshot_date', today),
      1000, { tiebreak: 'detachment_id' }),
    fetchAllRows<DetRow>(() =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('detachments')
        .select('id, name, reliever_ratio, clients!client_id(name)')
        .in('status', [...DETACHMENT_ACTIVE_STATUSES])),
  ])

  const dets = new Map<string, LackingDetInfo>()
  for (const d of detRows) {
    const client = Array.isArray(d.clients) ? (d.clients[0] ?? null) : d.clients
    dets.set(d.id, { name: d.name, reliever_ratio: d.reliever_ratio, clientName: client?.name ?? null })
  }

  const gaps = lackingRelieverRows(snaps, dets, ratioMode)
  const totalGap = gaps.reduce((acc, g) => acc + g.lacking, 0)
  const severity: CardData['severity'] =
    totalGap >= 20 ? 'danger' :
    totalGap >= 5  ? 'warn'   : 'ok'

  const ratioLabel: string = ratioMode === 'default' ? 'masterlist' : `${ratioMode}:1`
  // Row name suffix:
  //   default mode → " - <the pool main's reliever_ratio>" (e.g. "UP-Ayala TechnoHub - 4:1"), or no suffix if the
  //     main has no ratio configured.
  //   4 | 6 → " - 4:1" / " - 6:1" (the override applied uniformly).
  const overrideSuffix = ratioMode === 'default' ? null : ` - ${ratioMode}:1`

  const card: CardData = {
    heroNum: totalGap,
    severity,
    items: gaps.slice(0, 10).map(g => {
      const detRatio = dets.get(g.id)?.reliever_ratio ?? null
      const suffix = overrideSuffix ?? (detRatio ? ` - ${detRatio}` : '')
      return {
        id: g.id,
        name: `${g.name}${suffix}`,
        subText: g.clientName ?? '—',
        // "lacking / required" — e.g. "23 / 35" — matches the user's spec.
        rightLabel: `${g.lacking} / ${g.required}`,
        rightSeverity: (g.lacking >= 10 ? 'danger' : g.lacking >= 5 ? 'warn' : 'ok') as CardData['severity'],
        href: `/dashboard/admin/deployment/demand?view=relievers`,
      }
    }),
    asOfMs: Date.now(),
    viewAllHref: '/dashboard/admin/deployment/demand?view=relievers',
    emptyMessage: snaps.length === 0
      ? 'No demand snapshot yet today.'
      : `No detachments are short on relievers (${ratioLabel}).`,
  }
  return { ratioMode, card }
}
