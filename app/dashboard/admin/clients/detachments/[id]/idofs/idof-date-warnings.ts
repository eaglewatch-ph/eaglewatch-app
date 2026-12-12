// app/dashboard/admin/clients/detachments/[id]/idofs/idof-date-warnings.ts
//
// Non-blocking date sanity hints for the IDOF form (amber text under a field).
// Pure and client-safe: every date is a 'YYYY-MM-DD' string compared as a
// string (ISO dates sort lexicographically), so no Date object and no timezone
// can shift a day. `todayStr` is the server-computed PHT date (the form's
// `todayStr` prop), never the browser clock. These never block Save; the hard
// errors in validate-idof.ts are unchanged.

export type IdofDateValues = {
  request_date?: string | null
  start_date?: string | null
  reported_date?: string | null
  received_date?: string | null
  accounting_informed_at?: string | null
  accounting_confirmed_at?: string | null
}

export type IdofDateField = keyof IdofDateValues
export type IdofDateWarnings = Partial<Record<IdofDateField, string>>

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/

/** The value as a real calendar date string, or null when blank / malformed / not a real day. */
function clean(v: string | null | undefined): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  const m = ISO_DATE.exec(s)
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  if (month < 1 || month > 12 || day < 1) return null
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
  return day <= days ? s : null
}

export function idofDateWarnings(values: IdofDateValues, todayStr: string): IdofDateWarnings {
  const today = clean(todayStr)
  const request = clean(values.request_date)
  const start = clean(values.start_date)
  const reported = clean(values.reported_date)
  const received = clean(values.received_date)
  const informed = clean(values.accounting_informed_at)
  const confirmed = clean(values.accounting_confirmed_at)

  const out: Record<string, string[]> = {}
  const add = (field: IdofDateField, msg: string) => { (out[field] ??= []).push(msg) }

  if (request && today && request > today) add('request_date', 'Request date is in the future.')
  if (reported && today && reported > today) add('reported_date', 'Reported date is in the future.')
  if (received && today && received > today) add('received_date', 'Received date is in the future.')
  if (start && request && start < request) add('start_date', 'Start date is before the request date.')
  if (received && reported && received < reported) add('received_date', 'Received date is before the reported date.')
  if (confirmed && informed && confirmed < informed) {
    add('accounting_confirmed_at', 'Accounting acknowledged date is before the date it was sent to Accounting.')
  }

  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.join(' ')])) as IdofDateWarnings
}
