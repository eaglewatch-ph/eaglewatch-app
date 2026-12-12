// The user sentences for materialize_one_request's own refusals: EWT02 closed target (3b-1 B8), EWT03 request changed while waiting and EWT04
// target store busy (#2131 / store-busy, migration 20261206100000), the last two fixed text, and EWT06 start date not reached (#2647, migration 20270117100900).
// For EWT02 SQL raises SQLSTATE EWT02 with a developer-readable MESSAGE and DETAIL = JSON text {"detachment_id","detachment_name","end_date"}; EWT06 carries a fixed,
// date-free MESSAGE and DETAIL = JSON text {"start_date","today"} (Manila dates, YYYY-MM-DD); the UI sentence is built from the parsed DETAIL, never from the raw
// message. Pure (no I/O, no logging): callers log constants + ids only (h14).

import { formatDatePHT } from '@/lib/datetime/pht'
import { STORE_RECORD_BUSY_MESSAGE } from '@/lib/movements/commit-messages'

const CANCEL_AND_REFILE = "Cancel this request and file a new transfer to an open store."
const GENERIC = `The store this transfer was approved for has closed, so it can't take this guard. ${CANCEL_AND_REFILE}`
/** EWT03: the request was cancelled, un-approved or materialized by someone else while this call waited for the guard's lock. */
export const REQUEST_CHANGED_MESSAGE =
  'This request changed while it was being processed — it was cancelled, returned to Pending or already started. Reload to see its current state.'

/** EWT06 when its DETAIL is missing or malformed: the same refusal without the two dates. */
const EARLY_FALLBACK = "Can't start this request before its start date."
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/**
 * The fixed sentence for the refusals materialize_one_request raises with its own SQLSTATE, or null for anything else (the caller keeps its
 * own handling): EWT02 (the transfer's target store closed; built from the parsed DETAIL), EWT03 (the request changed while waiting),
 * EWT04 (the target store's row stayed locked past the 5 s bound: busy, retry) and EWT06 (the start date has not arrived; the sentence of the
 * materializeNow pre-read, from the parsed DETAIL). Nothing was written in any of them.
 */
export function materializeErrorMessage(error: { code?: unknown; message?: unknown; details?: unknown } | null | undefined): string | null {
  if (!error) return null
  if (error.code === 'EWT03') return REQUEST_CHANGED_MESSAGE
  if (error.code === 'EWT04') return STORE_RECORD_BUSY_MESSAGE
  if (error.code === 'EWT06') return earlyMessage(error.details)
  if (error.code !== 'EWT02') return null
  let parsed: unknown = null
  if (typeof error.details === 'string' && error.details.trim()) {
    try { parsed = JSON.parse(error.details) } catch { parsed = null }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return GENERIC
  const d = parsed as Record<string, unknown>
  const nameOk = d.detachment_name === null || d.detachment_name === undefined || typeof d.detachment_name === 'string'
  const dateOk = d.end_date === null || d.end_date === undefined || typeof d.end_date === 'string'
  if (!nameOk || !dateOk) return GENERIC
  const name = typeof d.detachment_name === 'string' && d.detachment_name ? d.detachment_name : 'That store'
  const end = typeof d.end_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.end_date) ? d.end_date : null
  const phrase = end ? `which closed on ${formatDatePHT(end)}` : 'which is closed'
  return `${name}, ${phrase}, can't take this guard. ${CANCEL_AND_REFILE}`
}

/** The EWT06 sentence from the DETAIL JSON; both values must be plain YYYY-MM-DD, else the fixed fallback (nothing from the database is echoed unchecked). */
function earlyMessage(details: unknown): string {
  let parsed: unknown = null
  if (typeof details === 'string' && details.trim()) {
    try { parsed = JSON.parse(details) } catch { parsed = null }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return EARLY_FALLBACK
  const d = parsed as Record<string, unknown>
  if (typeof d.start_date !== 'string' || typeof d.today !== 'string' || !ISO_DATE.test(d.start_date) || !ISO_DATE.test(d.today)) return EARLY_FALLBACK
  return `Can't start this request before its start date (${d.start_date}); today is ${d.today}`
}
