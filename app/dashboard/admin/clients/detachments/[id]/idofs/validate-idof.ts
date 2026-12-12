// app/dashboard/admin/clients/detachments/[id]/idofs/validate-idof.ts
//
// Pure, client-safe save-time checks for the IDOF form, run by createIdof /
// updateIdof BEFORE any write. A failure carries `field` (the form input's
// `name`) so the form can scroll to and highlight the offending input.
//
// `start_date` must be the RAW form value: parseIdofForm falls a blank
// start_date back to today, which would make "no start date" look valid.
// Callers pass `{ ...parsed, start_date: <raw FormData value> }`.

import { ACK_BY_NAME_TOO_LONG, ackByNameTooLong } from '@/lib/idof/confirmed-by-name'

export type IdofValidationInput = {
  start_date: string | null | undefined
  end_date: string | null | undefined
  post_type: 'permanent' | 'temporary' | string | null | undefined
  hours_per_day: number
  /** Already trimmed by parseIdofForm (null when blank or when the acknowledged date is blank). */
  accounting_confirmed_by_name?: string | null
}

export type IdofValidationResult = { error: string; field: string }

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "2023-12-31" -> "31 Dec 2023", from the string alone (no Date, no locale). */
export function formatCapDate(iso: string): string {
  const [y, m, d] = iso.split('-')
  return `${Number(d)} ${MONTHS[Number(m) - 1] ?? m} ${y}`
}

/**
 * True when an imported (synthetic_end_date) row's stored capped end date sits
 * BEFORE the typed start date: a blank End Date would then keep a cap that ends
 * before the row starts. Shared by validateIdof (server) and the form (required).
 */
export function startPassesSyntheticCap(
  start: string | null | undefined,
  original: { end_date?: string | null; synthetic_end_date?: boolean | null } | null | undefined,
): boolean {
  const s = (start ?? '').trim()
  const cap = original?.end_date
  return original?.synthetic_end_date === true && !!cap && isRealDate(s) && s > cap
}

function isRealDate(s: string): boolean {
  if (!ISO_DATE.test(s)) return false
  const d = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

/**
 * `mode: 'update'` keeps a temporary row without an end date saveable —
 * imported rows carry a synthesized end date (synthetic_end_date) and an admin
 * editing only a remark must not be blocked. `original` is the pre-update row
 * (update mode): a row that had a REAL end date (set, not synthetic) can't have
 * it blanked, since an open-ended temporary post would count towards headcount
 * forever. Likewise an UPDATE that turns a non-temporary row into a temporary
 * one needs an end date (a deliberate type change, unlike a remark-only edit).
 * A synthetic row whose start date is moved past its kept cap with End Date
 * blank is refused (the row would end before it starts).
 */
export function validateIdof(
  input: IdofValidationInput,
  opts: { mode: 'create' | 'update'; original?: { end_date?: string | null; synthetic_end_date?: boolean; post_type?: string | null } | null },
): IdofValidationResult | null {
  const start = (input.start_date ?? '').trim()
  const end = (input.end_date ?? '').trim()

  if (!isRealDate(start)) return { error: 'Pick a start date.', field: 'start_date' }

  if (end && !isRealDate(end)) return { error: 'Pick a valid end date.', field: 'end_date' }
  const hadRealEnd = !!opts.original?.end_date && !opts.original.synthetic_end_date
  const becomesTemporary = !!opts.original?.post_type && opts.original.post_type !== 'temporary'
  // A blank End Date on a synthetic-end-date row keeps the stored capped date
  // (applySyntheticEndDate), so the row still HAS an end date.
  const keepsSyntheticEnd = opts.mode === 'update' && !!opts.original?.synthetic_end_date
  if (!end && !keepsSyntheticEnd && input.post_type === 'temporary' && (opts.mode === 'create' || hadRealEnd || becomesTemporary)) {
    return { error: 'A temporary IDOF needs an end date.', field: 'end_date' }
  }
  if (!end && keepsSyntheticEnd && startPassesSyntheticCap(start, opts.original)) {
    return {
      error: `This imported line has an auto-filled end date of ${formatCapDate(opts.original!.end_date!)}. Enter its real end date to move the start date past it.`,
      field: 'end_date',
    }
  }
  if (end && end < start) {
    return { error: "End date can't be before the start date.", field: 'end_date' }
  }

  const h = input.hours_per_day
  if (typeof h !== 'number' || !Number.isFinite(h) || h <= 0 || h > 24) {
    return { error: 'Hours per day must be more than 0 and at most 24.', field: 'hours_per_day' }
  }

  if (ackByNameTooLong(input.accounting_confirmed_by_name ?? null)) {
    return { error: ACK_BY_NAME_TOO_LONG, field: 'accounting_confirmed_by_name' }
  }

  return null
}

/**
 * Shapes an UPDATE payload for a row whose end date the importer synthesized
 * (synthetic_end_date = true; pre-2024 rows are capped at 2023-12-31 so they
 * stay out of live headcount). The edit form hides that date, so a blank End
 * Date means "keep it", not "clear it": end_date is left OUT of the payload and
 * the stored cap survives. A typed real date replaces it and clears the flag.
 * Any other row passes through unchanged.
 */
export function applySyntheticEndDate<T extends { end_date?: string | null }>(
  payload: T,
  original: { synthetic_end_date?: boolean | null } | null | undefined,
): Omit<T, 'end_date'> & { end_date?: string | null; synthetic_end_date?: boolean } {
  if (original?.synthetic_end_date !== true) return payload
  if (!payload.end_date) {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { end_date, ...rest } = payload
    return rest
  }
  return { ...payload, synthetic_end_date: false }
}
