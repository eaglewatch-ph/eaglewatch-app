// lib/uir-stats/deltas.ts
// Every headline KPI of PR1-PR3 measured against the previous window, in one list.
// Consumed by the Targets card and by insights.ts's compliance rule. Pure.
import { fmtDelta, type Delta } from './format'
import type { UirStatsTargets } from './targets'
import type { UirStatsResult } from './types'

export type KpiDeltaRow = {
  key: 'total' | 'per_guard_day' | 'ge2' | 'pending' | 'approval_rate' | 'turnaround_p50' | 'within_24h' | 'photo_rate'
  label: string
  /** The current value in the unit named by `unit`. Never NaN. */
  current: number
  previous: number | null
  unit: string
  delta: Delta | null
  /** True when a target exists for this row and the current value misses it. */
  underTarget: boolean
}

const ratio = (num: number, den: number): number => (den ? num / den : 0)

export function kpiDeltas(cur: UirStatsResult, prev: UirStatsResult | null, targets: UirStatsTargets): KpiDeltaRow[] {
  if (!prev) return []
  const k = cur.kpis, p = prev.kpis

  // guard_days is its own top-level key since 20260909110000 (design D9), so both
  // windows must have carried it here — the caller waits for it before building deltas.
  const curPerGd = ratio(k.total, cur.guard_days.days)
  const prevPerGd = ratio(p.total, prev.guard_days.days)
  const curGe2 = ratio(cur.guard_days.ge2, cur.guard_days.days) * 100
  const prevGe2 = ratio(prev.guard_days.ge2, prev.guard_days.days) * 100
  const curAppr = ratio(k.approved, k.decided) * 100
  const prevAppr = ratio(p.approved, p.decided) * 100
  const cur24 = ratio(k.within_24h, k.decided) * 100
  const prev24 = ratio(p.within_24h, p.decided) * 100
  const curPhoto = ratio(k.with_photo, k.total) * 100
  const prevPhoto = ratio(p.with_photo, p.total) * 100

  return [
    { key: 'total', label: 'Total UIRs', current: k.total, previous: p.total, unit: '',
      delta: fmtDelta(k.total, p.total, { goodWhen: 'up', unit: '' }), underTarget: false },
    { key: 'per_guard_day', label: 'UIRs per guard-day', current: curPerGd, previous: prevPerGd, unit: '',
      delta: fmtDelta(curPerGd, prevPerGd, { goodWhen: 'up', unit: '', decimals: 2, word: ['up', 'down'] }),
      underTarget: curPerGd < targets.perGuardDay },
    { key: 'ge2', label: 'Guards filing ≥ 2 a day', current: curGe2, previous: prevGe2, unit: '%',
      delta: fmtDelta(curGe2, prevGe2, { goodWhen: 'up', unit: 'pts', decimals: 1, word: ['up', 'down'] }),
      underTarget: false },
    { key: 'pending', label: 'Pending', current: k.pending, previous: p.pending, unit: '',
      delta: fmtDelta(k.pending, p.pending, { goodWhen: 'down', unit: '' }),
      underTarget: k.pending > targets.pendingAlert },
    { key: 'approval_rate', label: 'Approval rate', current: curAppr, previous: prevAppr, unit: '%',
      delta: fmtDelta(curAppr, prevAppr, { goodWhen: 'up', unit: 'pts', decimals: 1, word: ['up', 'down'] }),
      underTarget: false },
    // goodWhen:'down' means a DROP in hours is good, and fmtDelta's `word` tuple is
    // [wordWhenGood, wordWhenBad] keyed on TONE — so 'faster' comes first, not second.
    { key: 'turnaround_p50', label: 'Median turnaround', current: k.turnaround_p50_h ?? 0, previous: p.turnaround_p50_h, unit: 'h',
      delta: k.turnaround_p50_h === null ? null
        : fmtDelta(k.turnaround_p50_h, p.turnaround_p50_h, { goodWhen: 'down', unit: 'h', decimals: 1, word: ['faster', 'slower'] }),
      underTarget: false },
    { key: 'within_24h', label: 'Decided within 24 h', current: cur24, previous: prev24, unit: '%',
      delta: fmtDelta(cur24, prev24, { goodWhen: 'up', unit: 'pts', decimals: 1, word: ['up', 'down'] }),
      underTarget: cur24 / 100 < targets.within24h },
    { key: 'photo_rate', label: 'With photos', current: curPhoto, previous: prevPhoto, unit: '%',
      delta: fmtDelta(curPhoto, prevPhoto, { goodWhen: 'up', unit: 'pts', decimals: 1, word: ['up', 'down'] }),
      underTarget: curPhoto / 100 < targets.photoRate },
  ]
}
