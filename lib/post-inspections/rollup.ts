// lib/post-inspections/rollup.ts
//
// Pure math for the PR10 cross-detachment "By Client" view: no I/O, no
// React. Task 6 (a server loader) turns RPC rows into RollupDetachment[]
// and calls rollUpByClient; Task 7 (a client component) renders the result.
//
// Grouping mirrors the established precedent in
// lib/allowance/review-filters.ts (rollUpByClient there, ~line 154): bucket
// by client_id under a '__unassigned__' sentinel map key so a real client
// can never collide with the null-client bucket (a client id could in
// principle equal the literal string used for display), label it
// '(Unassigned)', and always sort it last regardless of how bad its numbers
// are — it isn't a client the agency can act on, so surfacing it as the
// "worst performer" would be misleading rather than actionable.

import { complianceBand, type ComplianceBand, type ComplianceCell } from './compliance'
import { isCellDue } from './coverage'
import type { InspectionRoundWindow } from './types'

/** A cell row for the crosscheck also needs to know which detachment it
 *  belongs to (compliance.ts's ComplianceCell doesn't, since that module
 *  operates within a single detachment). Intersection, not a re-typed
 *  literal, so a future column added to ComplianceCell can't silently
 *  diverge between the two shapes. */
export type ComplianceCellWithDet = ComplianceCell & { detachment_id: string }

/** One detachment's compliance summary, as the loader produces it — already
 *  aggregated (via aggregateTiles/overallBand) to a single filed/required/
 *  pct/band, not raw cells. */
export interface RollupDetachment {
  detachmentId: string
  detachmentName: string
  clientId: string | null
  clientName: string
  filed: number
  required: number
  pct: number | null
  band: ComplianceBand
  openFindings: number
  lastFiledDay: string | null
  everFiled: boolean
}

export interface ClientRollup {
  clientId: string | null
  clientName: string
  detachments: RollupDetachment[]
  filed: number
  required: number
  pct: number | null
  band: ComplianceBand
  openFindings: number
  siteCount: number
  filingSiteCount: number
}

const UNASSIGNED_KEY = '__unassigned__'

/**
 * Roll per-detachment compliance up to per-client. Sums credited filed and
 * required THEN divides — never averages the per-site percentages. Two
 * sites of very different size (4/4 = 100% vs 0/96 = 0%) must combine to
 * 4/100 = 4%, not a 50% mean: averaging would let a tiny compliant site
 * mask a large failing one, which is exactly the question a client-level
 * rollup exists to answer.
 */
export function rollUpByClient(rows: RollupDetachment[]): ClientRollup[] {
  type Bucket = {
    clientId: string | null
    clientName: string
    detachments: RollupDetachment[]
    filed: number
    required: number
    openFindings: number
    filingSiteCount: number
  }

  const buckets = new Map<string, Bucket>()
  for (const r of rows) {
    const key = r.clientId ?? UNASSIGNED_KEY
    let b = buckets.get(key)
    if (!b) {
      b = {
        clientId: r.clientId,
        clientName: r.clientId ? (r.clientName || '(Unknown client)') : '(Unassigned)',
        detachments: [],
        filed: 0,
        required: 0,
        openFindings: 0,
        filingSiteCount: 0,
      }
      buckets.set(key, b)
    }
    b.detachments.push(r)
    b.filed += r.filed
    b.required += r.required
    b.openFindings += r.openFindings
    if (r.everFiled) b.filingSiteCount += 1
  }

  const clients: ClientRollup[] = Array.from(buckets.values()).map((b) => {
    const pct = b.required > 0 ? Math.round((b.filed / b.required) * 100) : null
    return {
      clientId: b.clientId,
      clientName: b.clientName,
      // Worst-pct first within a client, ties broken by name, so the
      // sites most in need of attention surface at the top of the group.
      detachments: [...b.detachments].sort((a, c) => {
        const ap = a.pct ?? 101
        const cp = c.pct ?? 101
        return ap !== cp ? ap - cp : a.detachmentName.localeCompare(c.detachmentName)
      }),
      filed: b.filed,
      required: b.required,
      pct,
      band: complianceBand(b.filed, b.required),
      openFindings: b.openFindings,
      siteCount: b.detachments.length,
      filingSiteCount: b.filingSiteCount,
    }
  })

  const bandRank: Record<ComplianceBand, number> = { zero: 0, red: 1, amber: 2, green: 3, na: 4 }
  return clients.sort((a, c) => {
    // (Unassigned) is not a client the agency can act on — pin it last no
    // matter how bad its numbers are, mirroring how buildScorecards pins
    // its NO_DAR_KEY bucket to the end regardless of pct.
    if (a.clientId === null) return 1
    if (c.clientId === null) return -1
    if (bandRank[a.band] !== bandRank[c.band]) return bandRank[a.band] - bandRank[c.band]
    const ap = a.pct ?? 101
    const cp = c.pct ?? 101
    if (ap !== cp) return ap - cp
    return a.clientName.localeCompare(c.clientName)
  })
}

export interface OnDutyNoRoundsRow {
  detachmentId: string
  detachmentName: string
  assignmentId: string
  areaName: string
  supervisorEmployeeId: string | null
  supervisorName: string
  shift: string
  day: string
  filed: number
  required: number
}

/**
 * The "supervisor-on-duty crosscheck": shifts where a DAR shows a
 * supervisor signed on at their supervisory post (dar_filed=true) and
 * required > 0 rounds were expected but ZERO were filed. A cell with
 * dar_filed === false is excluded entirely — that's a modelled
 * "unattributed" state (no attendance record to check against at all), not
 * evidence anyone failed to do rounds, so surfacing it here would turn a
 * data gap into an accusation of a specific person.
 */
export function deriveOnDutyNoRounds(
  cells: ComplianceCellWithDet[],
  detachmentNames: Record<string, string>,
  nowMs: number,
  windowsByDet: Record<string, InspectionRoundWindow[]>,
): OnDutyNoRoundsRow[] {
  const rows: OnDutyNoRoundsRow[] = []
  for (const c of cells) {
    if (!isCellDue(c, nowMs, windowsByDet[c.detachment_id] ?? [])) continue
    if (!c.dar_filed) continue
    if (c.required <= 0) continue
    if (c.filed !== 0) continue
    rows.push({
      detachmentId: c.detachment_id,
      detachmentName: detachmentNames[c.detachment_id] ?? c.detachment_id,
      assignmentId: c.assignment_id,
      areaName: c.area_name,
      supervisorEmployeeId: c.supervisor_employee_id,
      supervisorName: c.supervisor_name ?? 'Supervisory post unmanned',
      shift: c.shift,
      day: c.day,
      filed: c.filed,
      required: c.required,
    })
  }
  return rows.sort((a, b) => {
    if (a.day !== b.day) return a.day < b.day ? 1 : -1
    return a.detachmentName.localeCompare(b.detachmentName)
  })
}
