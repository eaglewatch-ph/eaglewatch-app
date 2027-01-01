// lib/soundoff/own-site-scope.ts
//
// The staff "own-site" set for guard sound-off WRITES, read from the ONE database definition
// (viewer_scope_detachment_ids(): own detachment_supervisors ∪ head-client detachments ∪ the detachments of the viewer's
// sa_store_assignments). The same helper backs the guard_soundoffs INSERT policy, so the app check and the RLS check can no
// longer disagree (the old TS set omitted the store-assignment arm). Coverage is NOT part of it and confers no write.
import type { createClient } from '@/lib/supabase/server'

type SessionClient = Awaited<ReturnType<typeof createClient>>

/**
 * `null` = every detachment (admin tier); otherwise the viewer's own-site detachment ids. Fails CLOSED: an rpc error or a
 * non-array answer is `[]` (no own sites), never "all". Constant-message log only (no raw database text).
 */
export async function getOwnSiteDetachmentIds(supabase: SessionClient, isAdmin: boolean): Promise<string[] | null> {
  if (isAdmin) return null
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any).rpc('viewer_scope_detachment_ids')
    if (error || !Array.isArray(data)) {
      console.warn('[own-site] viewer_scope_detachment_ids failed; own-site scope is empty')
      return []
    }
    return [...new Set((data as unknown[]).filter((x): x is string => typeof x === 'string'))]
  } catch {
    console.warn('[own-site] viewer_scope_detachment_ids threw; own-site scope is empty')
    return []
  }
}

type DbError = { code?: string; message?: string } | null | undefined

/** The DB backstop trigger refused a staff-filed Start/Day-off inside a closed payroll period (fixed, data-free message). */
export function isSoundoffPeriodClosedError(err: DbError): boolean {
  return err?.message === 'soundoff_period_closed'
}

/** The derive trigger refused a plain guard re-pointing its report to a guard it does not own (42501, fixed message). */
export function isSoundoffGuardChangeRefused(err: DbError): boolean {
  return err?.code === '42501' && err?.message === 'soundoff_guard_change_refused'
}

/** Fixed copy for isSoundoffGuardChangeRefused (never the raw database text). */
export const SOUNDOFF_GUARD_CHANGE_REFUSED_MESSAGE = 'You can only file sound-offs for yourself.'

/**
 * The database refused an own filing whose time is not its now (42501, fixed message): guard_soundoffs_filing_time_trg, or for
 * sa_soundoffs the provenance guard. The app stamps its own time, so this only answers a filing that waited too long; the caller
 * retries with a fresh stamp.
 */
export function isSoundoffFilingTimeRefused(err: DbError): boolean {
  return err?.code === '42501' && (err.message === 'soundoff_filing_time_refused' ||
    err.message === "A sound-off's time is set when it is filed; only a payroll correction can change it.")
}

/** The same trigger refused an own filing that carries a backfill reason code (42501, fixed message): own filings are never backfills. */
export function isSoundoffSelfBackfillRefused(err: DbError): boolean {
  return err?.code === '42501' && err?.message === 'soundoff_self_backfill_refused'
}

/** Fixed copy for anyone (admin tier included, #170) backfilling their own sound-off (app check before any write, and the database refusal above). */
export const SOUNDOFF_SELF_BACKFILL_REFUSED_MESSAGE = "You can't backfill your own sound-off. Ask another SA or an admin."
