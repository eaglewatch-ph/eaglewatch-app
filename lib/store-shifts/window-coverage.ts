// lib/store-shifts/window-coverage.ts
//
// How much of the Scheduled (duty-window) figure is real, and which stores need
// what (spec §2.2). Read by the coverage note, the `nowindow=1` store filter, the
// PDF footnote, and — through the shared backfillableShifts predicate — matches
// the backfill dialog's site set exactly.

import type { DqItem, StoreRollup } from './manpower-rollup'
import type { ClientShiftConfig } from './clients'
import { backfillableShifts, type ShiftFlags } from './window-fill'

export interface WindowCoverage {
  total: number
  /** Window-basis stores with no open problem: every authorized shift this client uses has a window. */
  fullyCovered: number
  fillable: Set<string>
  manual: Set<string>
  unauthorized: Set<string>
  problem: Set<string>
}

export function windowCoverage(
  stores: StoreRollup[],
  dq: DqItem[],
  config: Pick<ClientShiftConfig, 'dayOnly'>,
): WindowCoverage {
  const flags = new Map<string, ShiftFlags>()
  for (const i of dq) {
    if (i.kind !== 'idof_no_window') continue
    const f = flags.get(i.detId) ?? { day: false, night: false }
    f[i.shift] = true
    flags.set(i.detId, f)
  }
  const fillable = new Set<string>()
  const manual = new Set<string>()
  const unauthorized = new Set<string>()
  for (const s of stores) {
    const f = flags.get(s.id)
    if (!f) {
      // No live authorized post on any shift. Decided from DQ, never from McDo's
      // basis (windows-only makes every windowless McDo store 'none').
      if (s.basis !== 'window') unauthorized.add(s.id)
      continue
    }
    const fill = backfillableShifts(f, s.windowState, config.dayOnly)
    if (fill.day || fill.night) { fillable.add(s.id); continue }
    const halfTyped = (f.day && s.windowState.day === 'partial') || (!config.dayOnly && f.night && s.windowState.night === 'partial')
    const dayOnlyNightOnly = config.dayOnly && s.basis !== 'window' && f.night && !f.day
    if (halfTyped || dayOnlyNightOnly) manual.add(s.id)
  }
  const problem = new Set([...fillable, ...manual, ...unauthorized])
  // Invariant (spec §1): every non-window store lands in `problem`, so fullyCovered + problem.size === total.
  const fullyCovered = stores.filter((s) => s.basis === 'window' && !problem.has(s.id)).length
  return { total: stores.length, fullyCovered, fillable, manual, unauthorized, problem }
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export function describeCoverage(
  cov: WindowCoverage,
  opts: { isToday: boolean; strongEvidence?: number },
): { headline: string; clauses: string[] } | null {
  if (cov.problem.size === 0) return null
  const headline = `${opts.isToday ? '' : 'Duty windows today: '}Scheduled fully covers ${cov.fullyCovered} of ${cov.total} stores.`
  const clauses: string[] = []
  if (cov.fillable.size > 0) {
    const strong = opts.strongEvidence != null ? ` (${opts.strongEvidence} with strong sound-off evidence)` : ''
    clauses.push(`${cov.fillable.size} can be filled in bulk${strong}`)
  }
  if (cov.manual.size > 0) clauses.push(plural(cov.manual.size, 'needs a manual fix', 'need a manual fix'))
  if (cov.unauthorized.size > 0) clauses.push(plural(cov.unauthorized.size, 'has no authorization', 'have no authorization'))
  return { headline, clauses }
}

/** The one-line PDF footnote form of describeCoverage (shared by both PDF builders). */
export function formatCoverageNote(desc: ReturnType<typeof describeCoverage>): string | null {
  return desc ? `${desc.headline} ${desc.clauses.join(' · ')}` : null
}
