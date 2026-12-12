// Pure half-open interval algebra over epoch-ms numbers. Used by the SA
// payroll duty ledger for duty windows, activity unions, cover-up
// deduction, and idle-gap detection. `end` is exclusive.

export type Interval = { start: number; end: number }

/** Sort + merge overlapping/touching intervals; drops empty/inverted ones. */
export function unionIntervals(list: Interval[]): Interval[] {
  const items = list.filter((i) => i.end > i.start).slice().sort((a, b) => a.start - b.start)
  const out: Interval[] = []
  for (const it of items) {
    const last = out[out.length - 1]
    if (last && it.start <= last.end) {
      if (it.end > last.end) last.end = it.end
    } else {
      out.push({ start: it.start, end: it.end })
    }
  }
  return out
}

export function intersectIntervals(a: Interval[], b: Interval[]): Interval[] {
  const A = unionIntervals(a)
  const B = unionIntervals(b)
  const out: Interval[] = []
  let i = 0
  let j = 0
  while (i < A.length && j < B.length) {
    const start = Math.max(A[i].start, B[j].start)
    const end = Math.min(A[i].end, B[j].end)
    if (end > start) out.push({ start, end })
    if (A[i].end < B[j].end) i++
    else j++
  }
  return out
}

export function subtractIntervals(base: Interval[], remove: Interval[]): Interval[] {
  const A = unionIntervals(base)
  const R = unionIntervals(remove)
  const out: Interval[] = []
  for (const a of A) {
    let cur = a.start
    for (const r of R) {
      if (r.end <= cur || r.start >= a.end) continue
      if (r.start > cur) out.push({ start: cur, end: Math.min(r.start, a.end) })
      cur = Math.max(cur, r.end)
      if (cur >= a.end) break
    }
    if (cur < a.end) out.push({ start: cur, end: a.end })
  }
  return out
}

/** Total covered minutes of the union, rounded once at the end. */
export function totalMins(list: Interval[]): number {
  const ms = unionIntervals(list).reduce((sum, i) => sum + (i.end - i.start), 0)
  return Math.round(ms / 60_000)
}
