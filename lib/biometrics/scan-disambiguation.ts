// lib/biometrics/scan-disambiguation.ts
//
// Decide whether a scan cluster belongs to DS, NS, or is ambiguous.
//
// Rule (Decision #6): a cluster goes to the shift whose
// [shift_start − 2h, shift_end + 2h] window it falls into. Each shift has
// TWO sub-windows: in-side ([start − 2h, start + 2h]) and out-side
// ([end − 2h, end + 2h]). Mid-shift scans are ignored — only mounting
// and turnover are meaningful for the manhour audit.
//
// When the DS-in and NS-out windows (or DS-out and NS-in) collide at the
// 07:00 / 19:00 shift-change pivot, the tie-breaker is proximity-to-pivot:
// scans close to (within 30min of) or past the pivot belong to the *new*
// shift's in-side; scans more than 1h before the pivot belong to the *old*
// shift's out-side. The intermediate band (30min–60min before pivot) is
// ambiguous.

import { SHIFT_WINDOW_BUFFER_HOURS, type ScanCluster, type Shift, type ShiftAssignment } from './types'

export type DetachmentShiftTimes = {
  dutyDsStart: string | null   // "HH:MM"
  dutyDsEnd:   string | null
  dutyNsStart: string | null
  dutyNsEnd:   string | null
}

const BUFFER_MS = SHIFT_WINDOW_BUFFER_HOURS * 3600 * 1000
const MIN = 60 * 1000

/** Build a UTC instant from a PHT date string + HH:MM clock string. */
function phtAt(dateYmd: string, hhmm: string, dayDelta = 0): Date {
  const [y, mo, d] = dateYmd.split('-').map(Number)
  const [h, mi] = hhmm.split(':').map(Number)
  const utc = Date.UTC(y, mo - 1, d + dayDelta, h - 8, mi, 0)
  return new Date(utc)
}

/** Format a UTC Date to PHT date string YYYY-MM-DD. */
function phtDateOf(d: Date): string {
  const phtMs = d.getTime() + 8 * 3600 * 1000
  const x = new Date(phtMs)
  return `${x.getUTCFullYear()}-${String(x.getUTCMonth() + 1).padStart(2, '0')}-${String(x.getUTCDate()).padStart(2, '0')}`
}

type Window = {
  workDate: string
  shift: Shift
  side: 'in' | 'out'
  /** Pivot = the shift's start (for in-side) or end (for out-side). */
  pivotMs: number
  startMs: number
  endMs: number
}

function buildWindowsForDate(date: string, times: DetachmentShiftTimes): Window[] {
  const out: Window[] = []
  if (times.dutyDsStart && times.dutyDsEnd) {
    const dsStart = phtAt(date, times.dutyDsStart).getTime()
    const dsEnd   = phtAt(date, times.dutyDsEnd).getTime()
    out.push({ workDate: date, shift: 'DS', side: 'in',  pivotMs: dsStart, startMs: dsStart - BUFFER_MS, endMs: dsStart + BUFFER_MS })
    out.push({ workDate: date, shift: 'DS', side: 'out', pivotMs: dsEnd,   startMs: dsEnd   - BUFFER_MS, endMs: dsEnd   + BUFFER_MS })
  }
  if (times.dutyNsStart && times.dutyNsEnd) {
    // NS may cross midnight: if dutyNsEnd < dutyNsStart, end is next-day.
    const nsStart = phtAt(date, times.dutyNsStart).getTime()
    const endNextDay = times.dutyNsEnd < times.dutyNsStart
    const nsEnd   = phtAt(date, times.dutyNsEnd, endNextDay ? 1 : 0).getTime()
    out.push({ workDate: date, shift: 'NS', side: 'in',  pivotMs: nsStart, startMs: nsStart - BUFFER_MS, endMs: nsStart + BUFFER_MS })
    out.push({ workDate: date, shift: 'NS', side: 'out', pivotMs: nsEnd,   startMs: nsEnd   - BUFFER_MS, endMs: nsEnd   + BUFFER_MS })
  }
  return out
}

export function assignClusterToShift(
  cluster: ScanCluster,
  times: DetachmentShiftTimes,
): ShiftAssignment | null {
  const t = cluster.startAt.getTime()
  const phtDate = phtDateOf(cluster.startAt)

  // Build candidate windows for the cluster's PHT date AND the prior day
  // (because an NS-out window can land on the next morning).
  const phtDateUtcMs = Date.UTC(
    Number(phtDate.slice(0, 4)),
    Number(phtDate.slice(5, 7)) - 1,
    Number(phtDate.slice(8, 10)),
  )
  const priorPhtDateMs = phtDateUtcMs - 86_400_000
  const priorDate = `${new Date(priorPhtDateMs).getUTCFullYear()}-${String(new Date(priorPhtDateMs).getUTCMonth() + 1).padStart(2, '0')}-${String(new Date(priorPhtDateMs).getUTCDate()).padStart(2, '0')}`

  const windows = [
    ...buildWindowsForDate(priorDate, times),
    ...buildWindowsForDate(phtDate, times),
  ]
  const matched = windows.filter(w => t >= w.startMs && t <= w.endMs)

  if (matched.length === 0) return null

  // Single-shift fallback: if only DS times are defined, any matched window is DS.
  const hasNsTimes = times.dutyNsStart && times.dutyNsEnd
  if (!hasNsTimes) {
    const first = matched[0]
    return { workDate: first.workDate, shift: 'DS', side: first.side, ambiguous: false }
  }

  if (matched.length === 1) {
    const m = matched[0]
    return { workDate: m.workDate, shift: m.shift, side: m.side, ambiguous: false }
  }

  // >1 match: shift-change pivot overlap. Resolve by proximity-to-pivot.
  //
  // Picking the pivot: the matched windows from a shift-change collision
  // share the SAME pivot time (DS-start == prior-NS-end, or DS-end ==
  // NS-start). Use that shared pivot.
  //
  // Asymmetric tie-breaker (matches Inoza Feb 2026 empirical pattern):
  //   delta in (-30min, +15min]: close to pivot — assign based on whether
  //                              we're past it (out of OLD shift) or
  //                              approaching it (in of NEW shift).
  //   delta in [-60min, -30min]: pre-pivot ambiguous boundary.
  //   delta < -60min:            pre-pivot far — out-side of OLD shift.
  //   delta > +15min:            post-pivot far — in-side of NEW shift.
  const sharedPivot = matched[0].pivotMs
  const delta = t - sharedPivot
  const inMatch  = matched.find(w => w.side === 'in')
  const outMatch = matched.find(w => w.side === 'out')

  let preferred: Window
  let ambiguous = false

  if (delta >= -30 * MIN && delta <= 15 * MIN) {
    // Close to pivot. Past pivot (delta > 0) → wrapping up OLD shift's
    // turnover (out-side). Before pivot (delta ≤ 0) → mounting up NEW
    // shift (in-side).
    if (delta > 0) {
      preferred = outMatch ?? matched[0]
    } else {
      preferred = inMatch ?? matched[0]
    }
  } else if (delta > 15 * MIN) {
    // Well past pivot — already in NEW shift's mounting window.
    preferred = inMatch ?? matched[0]
  } else if (delta < -60 * MIN) {
    // Well before pivot — still wrapping up OLD shift's turnover.
    preferred = outMatch ?? matched[0]
  } else {
    // Boundary band (-60min to -30min before pivot): ambiguous.
    ambiguous = true
    preferred = matched.reduce((best, w) => {
      const dBest = Math.abs(t - best.pivotMs)
      const dW    = Math.abs(t - w.pivotMs)
      return dW < dBest ? w : best
    })
  }

  return { workDate: preferred.workDate, shift: preferred.shift, side: preferred.side, ambiguous }
}
