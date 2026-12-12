// lib/doc201/due-by-month.ts
// Pure shaper for the Overview "Renewals due by month" panel: rows from the
// doc201_due_by_month RPC → a zero-filled 12-month timeline + overdue bucket.
// No Supabase, no React — vitest-covered (strip.ts sibling pattern).

import { DOC201_GRID_KEYS, type Doc201GridKey } from './expiry'
import { addMonthsPHT } from '@/lib/datetime/pht'

export interface DueByMonthBucket {
  total: number
  perType: Partial<Record<Doc201GridKey, number>>
}

export interface DueByMonthData {
  /** Whole backlog (expiry strictly before the from-date), unbounded below. */
  overdue: DueByMonthBucket
  /** Exactly `count` consecutive months, zero-filled — the panel always
   *  renders a full timeline, so an empty month reads as "quiet", not gone. */
  months: ({ month: string } & DueByMonthBucket)[]
}

export interface DueByMonthRpcRow {
  month: string // 'overdue' | 'YYYY-MM'
  doc_key: string
  due_count: number
}

/** N consecutive 'YYYY-MM' keys starting at `from`'s month (noon-UTC anchored,
 *  invariant #5). */
export function monthKeysFrom(from: string, count: number): string[] {
  let first = `${from.slice(0, 7)}-01`
  const keys: string[] = []
  for (let i = 0; i < count; i++) {
    keys.push(first.slice(0, 7))
    first = addMonthsPHT(first, 1)
  }
  return keys
}

const KNOWN_KEYS = new Set<string>(DOC201_GRID_KEYS)

export function shapeDueByMonth(rows: DueByMonthRpcRow[], from: string, count: number): DueByMonthData {
  const emptyBucket = (): DueByMonthBucket => ({ total: 0, perType: {} })
  const overdue = emptyBucket()
  const monthKeys = monthKeysFrom(from, count)
  const byMonth = new Map<string, DueByMonthBucket>(monthKeys.map((m) => [m, emptyBucket()]))

  for (const r of rows) {
    if (!KNOWN_KEYS.has(r.doc_key)) continue
    const bucket = r.month === 'overdue' ? overdue : byMonth.get(r.month)
    if (!bucket) continue // out-of-range month (defensive; RPC horizon matches count)
    const key = r.doc_key as Doc201GridKey
    bucket.total += r.due_count
    bucket.perType[key] = (bucket.perType[key] ?? 0) + r.due_count
  }

  return { overdue, months: monthKeys.map((m) => ({ month: m, ...byMonth.get(m)! })) }
}
