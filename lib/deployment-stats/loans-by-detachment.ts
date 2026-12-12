// lib/deployment-stats/loans-by-detachment.ts
// "Loans by borrowing detachment" (#1906): the per-detachment split of the two loan figures. The nightly compute
// stores it in `deployment_stat_daily` next to the company total: metric `loans_started` / `loans_returned`, dim
// `det:<detachment uuid>` for a loan into a detachment and `det:none` for a loan with no destination on record.
//
// Everything that reads the loan keys for a TOTAL must select `dim = 'total'` (headlines, the summary rows, the
// charts): these `det:` rows are extra detail, never an addend of the total. This module is the one reader of the
// `det:` rows. It is pure; the page loads the names (server-side, `loadDetachmentNames`) and passes both in, so the
// client only ever receives names, counts and links.
import type { StatRow } from './types'

export const LOAN_METRIC_KEYS = ['loans_started', 'loans_returned'] as const

const DET_PREFIX = 'det:'
const DET_NONE = 'det:none'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The label of the bucket for loans stored with no borrowing detachment. */
export const NO_DETACHMENT_LABEL = 'No detachment on record'
/** The label of a detachment id whose name could not be resolved (deleted, or the name read failed). */
export const UNKNOWN_DETACHMENT_LABEL = 'Unnamed detachment'
/** The part of a range's loans no per-detachment row accounts for (days computed before the split existed). */
export const NOT_SPLIT_LOANS_LABEL = 'Not split by detachment'

const BORROWED_HREF = '/dashboard/admin/deployment/guard-movement/borrowed'

/** True for a per-detachment loan row (`det:<uuid>` or `det:none`). */
export function isLoanDetDim(dim: string): boolean {
  return dim.startsWith(DET_PREFIX)
}

/** The detachment uuid of a `det:<uuid>` dim; null for `det:none` and anything that is not a uuid. */
export function loanDetId(dim: string): string | null {
  if (!dim.startsWith(DET_PREFIX) || dim === DET_NONE) return null
  const id = dim.slice(DET_PREFIX.length)
  return UUID_RE.test(id) ? id : null
}

function isLoanRow(r: StatRow): boolean {
  return (LOAN_METRIC_KEYS as readonly string[]).includes(r.metric_key)
}

/** `rows` without the per-detachment loan rows: what goes to the client charts (they only ever read `total`). */
export function withoutLoanDetRows(rows: StatRow[]): StatRow[] {
  return rows.filter((r) => !(isLoanRow(r) && isLoanDetDim(r.dim)))
}

/** The distinct detachment ids the range's per-detachment loan rows name. */
export function loanDetachmentIds(rows: StatRow[], from: string, to: string): string[] {
  const ids = new Set<string>()
  for (const r of rows) {
    if (!isLoanRow(r) || r.day < from || r.day > to) continue
    const id = loanDetId(r.dim)
    if (id) ids.add(id)
  }
  return [...ids]
}

export type LoanDetachmentRow = {
  /** Stable React key (the dim). Never shown. */
  key: string
  name: string
  started: number
  returned: number
  /** Borrowed Guards, this borrowing detachment, every loan (open and returned). Null when the bucket has no detachment. */
  startedHref: string | null
  /** Borrowed Guards, this borrowing detachment, the returned loans. Null as above. */
  returnedHref: string | null
}

export type LoansByDetachment = {
  rows: LoanDetachmentRow[]
  /** The range totals from the `total` rows: the same figures as the Loans started / Loans returned headlines. */
  total: { started: number; returned: number }
}

/**
 * The card's model for [from, to]: one row per borrowing detachment with a non-zero count, sorted by started
 * (then returned) descending; a final "Not split by detachment" row when the `total` rows hold loans the detachment
 * rows do not (so the table always adds up to the headline figures). Null when the range holds no loan at all.
 * `names` maps a detachment uuid to its name.
 */
export function buildLoansByDetachment(
  rows: StatRow[], names: ReadonlyMap<string, string>, from: string, to: string,
): LoansByDetachment | null {
  const total = { started: 0, returned: 0 }
  const byDim = new Map<string, { started: number; returned: number }>()
  for (const r of rows) {
    if (!isLoanRow(r) || r.day < from || r.day > to) continue
    const field = r.metric_key === 'loans_started' ? 'started' : 'returned'
    if (r.dim === 'total') {
      total[field] += r.value
    } else if (r.dim === DET_NONE || loanDetId(r.dim)) {
      const slot = byDim.get(r.dim) ?? { started: 0, returned: 0 }
      slot[field] += r.value
      byDim.set(r.dim, slot)
    }
  }

  const out: LoanDetachmentRow[] = []
  let splitStarted = 0
  let splitReturned = 0
  for (const [dim, v] of byDim) {
    if (v.started === 0 && v.returned === 0) continue
    splitStarted += v.started
    splitReturned += v.returned
    const id = loanDetId(dim)
    out.push({
      key: dim,
      name: id ? (names.get(id) ?? UNKNOWN_DETACHMENT_LABEL) : NO_DETACHMENT_LABEL,
      started: v.started,
      returned: v.returned,
      startedHref: id ? `${BORROWED_HREF}?det=${id}&filter=all` : null,
      returnedHref: id ? `${BORROWED_HREF}?det=${id}&filter=returned` : null,
    })
  }
  out.sort((a, b) => b.started - a.started || b.returned - a.returned || a.name.localeCompare(b.name))

  const restStarted = total.started - splitStarted
  const restReturned = total.returned - splitReturned
  if (restStarted > 0 || restReturned > 0) {
    out.push({
      key: 'not-split', name: NOT_SPLIT_LOANS_LABEL,
      started: Math.max(0, restStarted), returned: Math.max(0, restReturned), startedHref: null, returnedHref: null,
    })
  }

  if (out.length === 0 && total.started === 0 && total.returned === 0) return null
  return { rows: out, total }
}
