// One IDOF line can be stored in several parts: "Set IDOF" (change_idof_hours_from) ends a line the day before the change and
// continues it in a copy with a new id (#809). The weekly digests chase a line once, so they regroup the parts here from
// stored columns. Anything unsure stays separate: chasing twice is safer than dropping a line.
import { addDaysPHT } from '@/lib/datetime/pht'

export type SplitLinePart = {
  detachment_id: string
  created_at: string
  request_type: string
  post_assignment: string | null
  idof_number: string | null
  start_date: string
  end_date: string | null
  /** NULL on a copy. */
  import_row_ref: string | null
  /** Report lines are never split, and one report can insert several lines at once. */
  augmentation_report_id: string | null
}

const continues = (a: SplitLinePart, b: SplitLinePart) =>
  !!a.end_date &&
  b.start_date > a.start_date && // a line that ends before it starts must not chain onto itself
  b.start_date === addDaysPHT(a.end_date, 1) &&
  !b.import_row_ref &&
  !a.augmentation_report_id &&
  !b.augmentation_report_id &&
  a.detachment_id === b.detachment_id &&
  a.created_at === b.created_at &&
  a.request_type === b.request_type &&
  a.post_assignment === b.post_assignment &&
  a.idof_number === b.idof_number

/** The parts of each line in start_date order; lines keep the input order of their first-seen row. */
export function groupSplitLines<T extends SplitLinePart>(rows: readonly T[]): T[][] {
  // One-to-one: a part has at most one successor and one predecessor, so two look-alike lines never merge into one.
  const next = new Map<T, T>()
  const continuation = new Set<T>()
  // Only a row starting the day after `a` ends can continue it, so look there instead of scanning every row (callers pass thousands).
  const startingOn = new Map<string, T[]>()
  const key = (r: T, day: string) => `${r.detachment_id}|${r.created_at}|${day}`
  for (const r of rows) {
    const k = key(r, r.start_date)
    const same = startingOn.get(k)
    if (same) same.push(r)
    else startingOn.set(k, [r])
  }
  for (const a of rows) {
    if (!a.end_date) continue
    const b = startingOn.get(key(a, addDaysPHT(a.end_date, 1)))?.find((r) => !continuation.has(r) && continues(a, r))
    if (!b) continue
    next.set(a, b)
    continuation.add(b)
  }
  const lineOf = new Map<T, T[]>()
  for (const head of rows) {
    if (continuation.has(head)) continue
    const parts: T[] = []
    for (let part: T | undefined = head; part; part = next.get(part)) {
      parts.push(part)
      lineOf.set(part, parts)
    }
  }
  return [...new Set(rows.map((r) => lineOf.get(r)!))]
}
