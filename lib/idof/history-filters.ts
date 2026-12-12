// lib/idof/history-filters.ts
// Pure parsing of the History Log searchParams into a typed filter object,
// plus the active-filter chip descriptors. No server imports.

import { addDaysPHT } from '@/lib/datetime/pht'

/** "Waiting on Accounting": sent to Accounting at least this many days ago and still not acknowledged. */
export const WAITING_ON_ACCOUNTING_DAYS = 7

/** Latest accounting_informed_at that counts as waiting (inclusive): PHT today minus 7 calendar days. */
export function waitingOnAccountingCutoff(today: string): string {
  return addDaysPHT(today, -WAITING_ON_ACCOUNTING_DAYS)
}

/** The "Waiting on Accounting" predicate as PostgREST conditions, shared by the Waiting on Accounting tab's ledger and its
 *  count badge so the pill number and the tab's row count cannot drift. Sent 7+ days ago and not yet acknowledged; a NULL
 *  accounting_informed_at never matches `lte`. `today` is the PHT calendar date. */
export function applyWaitingOnAccounting<Q extends Record<string, any>>(query: Q, today: string): Q {
  const q: any = query
  return q.lte('accounting_informed_at', waitingOnAccountingCutoff(today)).is('accounting_confirmed_at', null)
}

export type HistoryFilters = {
  year: number | null
  clientId: string | null
  detachmentId: string | null
  requestType: 'increase' | 'decrease' | null
  postType: 'permanent' | 'temporary' | null
  source: 'app' | 'sheet' | null
  flagged: boolean
  missingPaperTrail: boolean
  waitingOnAccounting: boolean
  q: string | null
}

type RawParams = Record<string, string | string[] | undefined>

function one(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v
}

export function parseHistoryFilters(params: RawParams): HistoryFilters {
  const yearRaw = one(params.year)
  const year = yearRaw && /^\d{4}$/.test(yearRaw) ? Number(yearRaw) : null
  const type = one(params.type)
  const post = one(params.post)
  const source = one(params.source)
  const q = one(params.q)?.trim()
  return {
    year,
    clientId: one(params.client) || null,
    detachmentId: one(params.det) || null,
    requestType: type === 'increase' || type === 'decrease' ? type : null,
    postType: post === 'permanent' || post === 'temporary' ? post : null,
    source: source === 'app' || source === 'sheet' ? source : null,
    flagged: one(params.flagged) === '1',
    missingPaperTrail: one(params.missingpt) === '1',
    waitingOnAccounting: one(params.waiting) === '1',
    q: q ? q : null,
  }
}

export type FilterChip = { key: string; label: string }

export function activeFilterChips(
  f: HistoryFilters,
  names: { clientNames: Record<string, string>; detachmentNames: Record<string, string> },
): FilterChip[] {
  const chips: FilterChip[] = []
  if (f.year != null) chips.push({ key: 'year', label: `Year: ${f.year}` })
  if (f.clientId) chips.push({ key: 'client', label: `Client: ${names.clientNames[f.clientId] ?? f.clientId}` })
  if (f.detachmentId) chips.push({ key: 'det', label: `Detachment: ${names.detachmentNames[f.detachmentId] ?? f.detachmentId}` })
  if (f.requestType) chips.push({ key: 'type', label: `Type: ${f.requestType === 'increase' ? 'Increase' : 'Decrease'}` })
  if (f.postType) chips.push({ key: 'post', label: `Post: ${f.postType === 'permanent' ? 'Permanent' : 'Temporary'}` })
  if (f.source) chips.push({ key: 'source', label: `Source: ${f.source === 'app' ? 'App' : 'Sheet'}` })
  if (f.flagged) chips.push({ key: 'flagged', label: 'Flagged' })
  if (f.missingPaperTrail) chips.push({ key: 'missingpt', label: 'Missing paper trail' })
  if (f.q) chips.push({ key: 'q', label: `Search: “${f.q}”` })
  return chips
}
