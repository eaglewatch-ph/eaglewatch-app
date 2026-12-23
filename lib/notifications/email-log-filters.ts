// Shared filter parsing for the Email Activity Log page and its CSV export, so the
// two read the same params the same way (the export once ignored `reason`).
import { phtDayBoundsUtc } from '@/lib/datetime/pht'

export type EmailLogFilters = {
  status: string
  source: string
  kind: string
  /** Raw comma-separated value, kept for building page links. */
  reason: string
  /** `reason` split on commas: the settings "held in 24h" badge links to several at once. */
  reasons: string[]
  recipient: string
  from: string
  to: string
}

export function parseEmailLogFilters(get: (key: string) => string | null | undefined): EmailLogFilters {
  const reason = get('reason')?.trim() || ''
  return {
    status: get('status')?.trim() || '',
    source: get('source')?.trim() || '',
    kind: get('kind')?.trim() || '',
    reason,
    reasons: reason ? reason.split(',').map((r) => r.trim()).filter(Boolean) : [],
    recipient: get('recipient')?.trim() || '',
    from: get('from') || '',
    to: get('to') || '',
  }
}

type FilterableQuery = {
  eq(column: string, value: string): FilterableQuery
  in(column: string, values: string[]): FilterableQuery
  ilike(column: string, pattern: string): FilterableQuery
  gte(column: string, value: string): FilterableQuery
  lte(column: string, value: string): FilterableQuery
}

export function applyEmailLogFilters<Q extends FilterableQuery>(query: Q, f: EmailLogFilters): Q {
  let q: FilterableQuery = query
  if (f.status) q = q.eq('status', f.status)
  if (f.source) q = q.eq('source', f.source)
  if (f.kind) q = q.eq('kind', f.kind)
  if (f.reasons.length > 0) q = q.in('reason', f.reasons)
  if (f.recipient) q = q.ilike('to_email', `%${f.recipient}%`)
  if (f.from) q = q.gte('created_at', phtDayBoundsUtc(f.from).gteUtc)
  if (f.to) q = q.lte('created_at', phtDayBoundsUtc(f.to).lteUtc)
  return q as Q
}
