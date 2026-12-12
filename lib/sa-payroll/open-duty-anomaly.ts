// lib/sa-payroll/open-duty-anomaly.ts
//
// The "SA incomplete duties" dashboard card's open-duty group. It is PR 2's pipeline, run exactly as the Open
// duties tab runs it, over exactly the history the unsubmitted reminder chases: the current period (while
// draft/missing) + the last DIGEST_LOOKBACK_PERIODS (12) finished periods that are still owed. Nothing here
// re-derives candidates, windows or pairing, so the card can never disagree with the tab or the Compliance badges.
//
// A failed read is UNKNOWN, never zero: any unavailable input or scan — and any candidate cell the scan
// said nothing about — comes back `unavailable`.

import 'server-only' // reaches the scan (ledger-batch → service-role client) and compliance-inputs
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AnomalyItem } from '@/lib/dashboard/anomalies/types'
import { DIGEST_LOOKBACK_PERIODS } from './unsubmitted-shared' // NOT unsubmitted-nudge/-digest (lint:request-now)
import { loadComplianceInputs, type ComplianceInputs } from './compliance-inputs'
import { candidateCells, buildBacklog, type BacklogRow } from './open-duty-backlog'
import type { ObligationCell } from './obligations'
import { scanOpenDuties } from './open-duty-scan'
import { openDutyFilterParams } from './open-duty-filter'
import { DEFAULT_OPEN_DUTY_WINDOW } from './open-duty-shared'
import { OPEN_DUTIES_PATH } from './anomaly-paths'

/** Same history the reminder chases (selectLookbackPeriods) — pinned by a test. */
export const ANOMALY_LOOKBACK_PERIODS = DIGEST_LOOKBACK_PERIODS

export type AnomalyBacklog =
  | { status: 'ok'; inputs: ComplianceInputs; candidates: ObligationCell[]; rows: BacklogRow[] }
  | { status: 'empty' }        // the reads succeeded and there is genuinely no roster / no period
  | { status: 'unavailable' }  // an input read or the scan failed, or a candidate cell came back unknown

/** Step 1 of the backlog: the compliance inputs and the candidate cells (no scan yet). `ok` carries what step 2 needs. */
export type AnomalyInputs =
  | { status: 'ok'; inputs: ComplianceInputs; candidates: ObligationCell[] }
  | { status: 'empty' }
  | { status: 'unavailable' }

/**
 * Step 1: read the inputs. Split out of `loadAnomalyBacklog` so a caller that also needs something derived from
 * `inputs` alone (the approved-payroll drift scan, which reads only `inputs.dmcRows`) can start it while step 2 runs.
 */
export async function loadAnomalyInputs(
  supabase: SupabaseClient,
  a: { today: string },
): Promise<AnomalyInputs> {
  const res = await loadComplianceInputs(supabase, { windowSize: ANOMALY_LOOKBACK_PERIODS, today: a.today, includeCurrent: true })
  if (!res.ok) return res.reason === 'unavailable' ? { status: 'unavailable' } : { status: 'empty' }
  return { status: 'ok', inputs: res.inputs, candidates: candidateCells(res.inputs.cells) }
}

/** Step 2: scan the candidate cells for open duties. Any unavailable scan, or an unknown cell, is `unavailable`. */
export async function scanAnomalyBacklog(
  supabase: SupabaseClient,
  a: { inputs: ComplianceInputs; candidates: ObligationCell[]; nowMs: number },
): Promise<AnomalyBacklog> {
  const { inputs, candidates } = a
  const scan = await scanOpenDuties(
    supabase,
    candidates.map((c) => ({ saId: c.saId, periodStart: c.period.start_date, periodEnd: c.period.end_date })),
    { nowMs: a.nowMs },
  )
  const backlog = buildBacklog({ candidates, scan })
  if (!backlog.available) return { status: 'unavailable' }
  // Belt: buildBacklog marks a cell the scan said nothing about as `unknown` and still reports available. Today the
  // scan fills every cell; if that ever changes, the card must not read an unknown cell as clean.
  for (const s of backlog.cellStates.values()) if (s.state === 'unknown') return { status: 'unavailable' }
  return { status: 'ok', inputs, candidates, rows: backlog.rows }
}

/** Both steps in sequence - every caller that does not need to overlap other work with the scan. */
export async function loadAnomalyBacklog(
  supabase: SupabaseClient,
  a: { today: string; nowMs: number },
): Promise<AnomalyBacklog> {
  const step1 = await loadAnomalyInputs(supabase, { today: a.today })
  if (step1.status !== 'ok') return { status: step1.status }
  return scanAnomalyBacklog(supabase, { inputs: step1.inputs, candidates: step1.candidates, nowMs: a.nowMs })
}

export const plural = (n: number, one: string, many: string) => (n === 1 ? one : many)

/** One item per SA. `rows` are already deduped per sound-off by buildBacklog; the text groups them per period,
 *  oldest period first ("3 open sound-offs: 0926 ×2, 1026 ×1"). Most open first, then by name, unknown SA last, then by id so equal names stay deterministic. */
export function openDutyItems(rows: BacklogRow[], nameBySa: Map<string, string>): AnomalyItem[] {
  const bySa = new Map<string, BacklogRow[]>()
  for (const r of rows) bySa.set(r.saId, [...(bySa.get(r.saId) ?? []), r])
  const built = [...bySa].map(([saId, list]) => {
    const perPeriod = new Map<string, { code: string; start: string; n: number }>()
    for (const r of list) {
      for (const p of r.periods) {
        const cur = perPeriod.get(p.periodStart) ?? { code: p.periodCode, start: p.periodStart, n: 0 }
        cur.n += 1
        perPeriod.set(p.periodStart, cur)
      }
    }
    const parts = [...perPeriod.values()].sort((x, y) => x.start.localeCompare(y.start)).map((p) => `${p.code} ×${p.n}`)
    const params = new URLSearchParams(openDutyFilterParams({ saId, periodId: null, kind: null, window: DEFAULT_OPEN_DUTY_WINDOW }))
    const known = nameBySa.has(saId)
    const item: AnomalyItem = {
      id: saId,
      name: nameBySa.get(saId) ?? '(unknown SA)',
      subText: `${list.length} open ${plural(list.length, 'sound-off', 'sound-offs')}: ${parts.join(', ')}`,
      href: `${OPEN_DUTIES_PATH}?${params.toString()}`,
      severity: 'danger',
    }
    return { item, n: list.length, known }
  })
  return built
    .sort((x, y) => y.n - x.n || Number(!x.known) - Number(!y.known) || x.item.name.localeCompare(y.item.name) || x.item.id.localeCompare(y.item.id))
    .map((b) => b.item)
}
