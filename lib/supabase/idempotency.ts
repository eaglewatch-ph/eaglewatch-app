/**
 * Idempotency guard for phone-submitted reports.
 *
 * Every report table has a `<table>_client_submission_id_key` UNIQUE index so
 * that a double-tap or an offline-queue replay of the SAME submission (same
 * `client_submission_id`) hits the index instead of inserting a duplicate row.
 * When that specific constraint trips, the submission already landed, so the
 * action should treat it as success.
 *
 * The bug this guards against: the submit actions used to treat ANY `23505`
 * (unique violation) as success. A different unique index failing — e.g. a
 * colliding `inspection_ref` — was therefore swallowed and the user was shown a
 * success screen even though nothing saved. (This caused the 2026-06-26
 * agency-wide inspection outage when `inspection_ref` overflowed past 999.)
 *
 * Only the client_submission_id index means "already saved". Any other 23505 is
 * a real failure that must surface to the user.
 */
export function isDuplicateClientSubmission(error: unknown): boolean {
  const e = error as { code?: string; message?: string; details?: string } | null
  if (!e || e.code !== '23505') return false
  // PostgREST puts the violated constraint name in `message`
  // ("...violates unique constraint \"<table>_client_submission_id_key\"")
  // and the conflicting column(s) in `details` ("Key (client_submission_id)=...").
  const haystack = `${e.message ?? ''} ${e.details ?? ''}`.toLowerCase()
  return haystack.includes('client_submission_id')
}

/**
 * Did an inspection visit index refuse this write (det #2327, SP #2429)? uq_<table>_sa_visit_once: one live dated visit per SA, site/store, date and exact times.
 * NEVER success by itself: it can also be the SA's own earlier filing of the same visit (or a race with this very submission), so a caller
 * must tell those apart (a read of this client_submission_id) before it answers.
 */
export function isDuplicateVisit(error: unknown): boolean {
  const e = error as { code?: string; message?: string; details?: string } | null
  if (!e || e.code !== '23505') return false
  return `${e.message ?? ''} ${e.details ?? ''}`.toLowerCase().includes('_sa_visit_once')
}

/**
 * Did the database DEFINITELY refuse a write (so nothing committed)?
 *
 * supabase-js resolves an insert failure as { error: { code, message, ... }, status }. Only an error that
 * carries a code, on a response that really came back (status !== 0), proves the database refused the
 * statement. Connection-class codes are excluded: SQLSTATE class 08 and 57P (the connection or server went
 * away, possibly around the commit) and PostgREST's own PGRST00x (cannot reach or load the database).
 * Anything else may follow a COMMITTED write whose response was lost, so a caller must not delete data the
 * write may point at.
 */
export function isDefiniteRefusal(err: { code?: unknown } | null | undefined, status: number | undefined): boolean {
  const code = typeof err?.code === 'string' ? err.code : ''
  if (!code || status === 0) return false
  return !/^(08|57P|PGRST00)/.test(code)
}
