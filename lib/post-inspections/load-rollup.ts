// lib/post-inspections/load-rollup.ts
// Server-only loader for the Post Inspections client rollup tab (PR10).
// Queries run as the user, so RLS applies underneath — the rollup must never
// become a way to read sites the caller could not otherwise see.

import { createClient } from '@/lib/supabase/server'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { aggregateTiles, overallBand, type ComplianceCell } from './compliance'
import type { InspectionRoundWindow } from './types'
import {
  rollUpByClient, deriveOnDutyNoRounds,
  type ClientRollup, type RollupDetachment, type ComplianceCellWithDet, type OnDutyNoRoundsRow,
} from './rollup'

export type RollupData = {
  clients: ClientRollup[]
  onDutyNoRounds: OnDutyNoRoundsRow[]
  enabledSiteCount: number
}

type ConfigRow = {
  detachment_id: string
  detachments: {
    id: string; name: string; status: string; client_id: string | null
    clients: { name: string } | null
  } | null
}

export async function loadRollup(from: string, to: string, nowMs: number): Promise<RollupData> {
  const supabase = await createClient()

  /* eslint-disable @typescript-eslint/no-explicit-any */
  const { data: cfgData, error: cfgErr } = await (supabase as any)
    .from('inspection_configs')
    .select('detachment_id, detachments!detachment_id(id, name, status, client_id, clients!client_id(name))')
    .eq('enabled', true)
  if (cfgErr) throw new Error(`post-inspections rollup: config query failed: ${cfgErr.message}`)

  const configs = ((cfgData ?? []) as ConfigRow[])
    .map((r) => r.detachments)
    .filter((d): d is NonNullable<ConfigRow['detachments']> =>
      !!d && (DETACHMENT_ACTIVE_STATUSES as readonly string[]).includes(d.status))

  if (configs.length === 0) return { clients: [], onDutyNoRounds: [], enabledSiteCount: 0 }

  const ids = configs.map((d) => d.id)
  const names: Record<string, string> = {}
  for (const d of configs) names[d.id] = d.name

  const { data: cellData, error: cellErr } = await (supabase as any)
    .rpc('get_inspection_compliance_multi', { p_detachment_ids: ids, p_from: from, p_to: to })
  if (cellErr) throw new Error(`post-inspections rollup: compliance RPC failed: ${cellErr.message}`)
  const cells = (cellData ?? []) as ComplianceCellWithDet[]

  // Open findings, per detachment. TWO reads, not one: the two anchors differ —
  // one carries an inspection_submissions!inner embed, the other has no join at
  // all — so a single query shape cannot express both.
  //
  // selectAllInChunks, not fetchAllRows, because `ids` is a scope filter that
  // grows with the roll-out: every detachment with inspections enabled lands in
  // it, so the id list is unbounded and would eventually truncate the request
  // URL — answered on a PARTIAL id list, with no error and quietly low counts.
  // It chunks the filter AND pages each chunk, and both caps bite here: the
  // missed_round backlog alone is past PostgREST's 1000-row response ceiling.
  // (The guard's "chunking does not compose" caveat is about counted —
  // `count: 'exact'` — queries and .or(); neither of these is either.)
  const [anchored, missed, windowRows] = await Promise.all([
    selectAllInChunks<{ detachment_id: string }>(ids, (chunk) => (supabase as any)
      .from('inspection_findings')
      .select('id, detachment_id, inspection_submissions!inner(inspection_date)')
      .in('detachment_id', chunk)
      .eq('status', 'open')
      .gte('inspection_submissions.inspection_date', from)
      .lte('inspection_submissions.inspection_date', to)),
    selectAllInChunks<{ detachment_id: string }>(ids, (chunk) => (supabase as any)
      .from('inspection_findings')
      .select('id, detachment_id')
      .in('detachment_id', chunk)
      .eq('status', 'open')
      .eq('kind', 'missed_round')
      .gte('details->>eff_date', from)
      .lte('details->>eff_date', to)),
    // Each site's own round windows: with the request clock they decide which
    // (day x shift) cells have ended and so count (isCellDue).
    selectAllInChunks<InspectionRoundWindow>(ids, (chunk) => (supabase as any)
      .from('inspection_round_windows')
      .select('id, detachment_id, shift, round_no, start_time, end_time')
      .in('detachment_id', chunk)),
  ])
  /* eslint-enable @typescript-eslint/no-explicit-any */

  const findingsByDet: Record<string, number> = {}
  for (const r of [...anchored, ...missed]) {
    findingsByDet[r.detachment_id] = (findingsByDet[r.detachment_id] ?? 0) + 1
  }

  const windowsByDet: Record<string, InspectionRoundWindow[]> = {}
  for (const w of windowRows) (windowsByDet[w.detachment_id] ??= []).push(w)

  const cellsByDet = new Map<string, ComplianceCell[]>()
  for (const c of cells) {
    const list = cellsByDet.get(c.detachment_id) ?? []
    list.push(c)   // ComplianceCellWithDet extends ComplianceCell — no cast needed
    cellsByDet.set(c.detachment_id, list)
  }

  const rows: RollupDetachment[] = configs.map((d) => {
    const detCells = cellsByDet.get(d.id) ?? []
    const tiles = aggregateTiles(detCells, { nowMs, windows: windowsByDet[d.id] ?? [] })
    const filedDays = detCells.filter((c) => (c.filed ?? 0) > 0).map((c) => c.day)
    filedDays.sort()
    return {
      detachmentId: d.id,
      detachmentName: d.name,
      clientId: d.client_id,
      clientName: d.clients?.name ?? '',
      filed: tiles.totalFiled,
      required: tiles.totalRequired,
      pct: tiles.overallPct,
      band: overallBand(tiles),
      openFindings: findingsByDet[d.id] ?? 0,
      lastFiledDay: filedDays.length > 0 ? filedDays[filedDays.length - 1] : null,
      everFiled: filedDays.length > 0,
    }
  })

  return {
    clients: rollUpByClient(rows),
    onDutyNoRounds: deriveOnDutyNoRounds(cells, names, nowMs, windowsByDet),
    enabledSiteCount: configs.length,
  }
}
