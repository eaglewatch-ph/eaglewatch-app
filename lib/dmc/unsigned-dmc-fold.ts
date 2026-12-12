// lib/dmc/unsigned-dmc-fold.ts
// Pure fold of the unsigned-DMC tracker: which (store, payroll period) pairs still have no signed live PAYROLL DMC.
// "Signed" = a live (not voided) payroll dmc_documents row with signed_at, exactly what the AWOL gate (lib/awol/dmc-gate.ts)
// counts; billing and beyond-12h documents never count. No server-only import so tests can load it.
import { isServedInPeriod, type ClosedPeriod } from '@/lib/detachments/served-on'

/** A store owes a signed DMC only for payroll periods that start on or after this date (owner 2026-12-07: from the first period after launch). */
export const UNSIGNED_DMC_FROM = '2026-12-07'

export type UnsignedDmcStatus = 'period_open' | 'not_saved' | 'awaiting_signature'

export type FoldInput = {
  stores: Array<{ id: string; name: string; status: string; end_date: string | null; start_date: string | null; batch_id: string; client_id: string; client_name: string }>
  periods: Array<{ id: string; batch_id: string; period_code: string; start_date: string; end_date: string; status: string; dmc_submission_date: string | null }>
  docs: Array<{ detachment_id: string; client_id: string; period_code: string; period_start: string; period_end: string; period_type: string; signed_at: string | null; voided_at: string | null }>
  closures: readonly ClosedPeriod[]
  saByDet: ReadonlyMap<string, string>
}

export type UnsignedDmcRow = {
  detachmentId: string
  detachmentName: string
  clientId: string
  clientName: string
  periodCode: string
  periodStart: string
  periodEnd: string
  status: UnsignedDmcStatus
  dueDate: string | null
  overdue: boolean
  saName: string | null
}

const ACTIVE = ['operational', 'single_post']

/** The shared served-on rule, plus the closure intervals of a REOPENED active store (the shared rule treats every active store as served): an active store is checked as one with no last day. */
function served(s: Pick<FoldInput['stores'][number], 'id' | 'status' | 'end_date'>, closures: readonly ClosedPeriod[], start: string, end: string): boolean {
  const open = ACTIVE.includes(s.status) ? { id: s.id, status: 'terminated', end_date: '9999-12-31' } : { id: s.id, status: s.status, end_date: s.end_date }
  return isServedInPeriod(open, closures, start, end)
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * Was the store in service on at least one day of the period (after its own start date, outside its closures)? Shared by the admin fold
 * and the SA list so both surfaces agree on which store-periods are owed.
 */
export function storeOwesPeriod(
  s: Pick<FoldInput['stores'][number], 'id' | 'status' | 'end_date' | 'start_date'>,
  closures: readonly ClosedPeriod[],
  periodStart: string,
  periodEnd: string,
): boolean {
  // A store that starts service after the period ended never owed it; one that starts inside it owes only from its start day.
  if (s.start_date && periodEnd < s.start_date) return false
  const from = s.start_date && s.start_date > periodStart ? s.start_date : periodStart
  return served(s, closures, from, periodEnd)
}

/** `today` is the PHT calendar date (YYYY-MM-DD). Only periods that have ended (end_date < today) can be owed. */
export function foldUnsignedDmc(input: FoldInput, today: string): UnsignedDmcRow[] {
  const periodsByBatch = new Map<string, FoldInput['periods']>()
  for (const p of input.periods) {
    if (p.start_date < UNSIGNED_DMC_FROM || p.end_date >= today) continue
    const list = periodsByBatch.get(p.batch_id)
    if (list) list.push(p)
    else periodsByBatch.set(p.batch_id, [p])
  }

  // (detachment, client, period code, start, end) of the live signed payroll documents, and of any live payroll document. The dates are part of the
  // key: an admin can move a closed period's dates with the code kept, and a copy signed for the old dates does not cover the new ones
  // and so does a copy signed for another client (the same identity saDmcButtons compares).
  const signed = new Set<string>()
  const saved = new Set<string>()
  for (const d of input.docs) {
    if (d.period_type !== 'payroll' || d.voided_at) continue
    const k = `${d.detachment_id}:${d.client_id}:${d.period_code}:${d.period_start}:${d.period_end}`
    saved.add(k)
    if (d.signed_at) signed.add(k)
  }

  const rows: UnsignedDmcRow[] = []
  for (const s of input.stores) {
    for (const p of periodsByBatch.get(s.batch_id) ?? []) {
      if (!storeOwesPeriod(s, input.closures, p.start_date, p.end_date)) continue
      const key = `${s.id}:${s.client_id}:${p.period_code}:${p.start_date}:${p.end_date}`
      if (signed.has(key)) continue
      const status: UnsignedDmcStatus = p.status !== 'closed' ? 'period_open' : saved.has(key) ? 'awaiting_signature' : 'not_saved'
      const dueDate = p.dmc_submission_date ?? null
      rows.push({
        detachmentId: s.id, detachmentName: s.name, clientId: s.client_id, clientName: s.client_name,
        periodCode: p.period_code, periodStart: p.start_date, periodEnd: p.end_date,
        status, dueDate, overdue: dueDate !== null && today > dueDate, saName: input.saByDet.get(s.id) ?? null,
      })
    }
  }

  return rows.sort((a, b) =>
    Number(b.overdue) - Number(a.overdue)
    || (a.dueDate === b.dueDate ? 0 : a.dueDate === null ? 1 : b.dueDate === null ? -1 : cmp(a.dueDate, b.dueDate))
    || cmp(a.detachmentName, b.detachmentName)
    || cmp(a.periodCode, b.periodCode))
}
