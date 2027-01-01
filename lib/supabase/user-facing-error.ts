// lib/supabase/user-facing-error.ts
//
// The server half of "never show raw error text". A server action that returns `{ error: <dbError>.message }`
// hands a Postgres / PostgREST message ("duplicate key value violates unique constraint …", "JSON object
// requested, multiple (or no) rows returned") straight to a toast. Some messages ARE meant for the user — a
// business rule raised in SQL ("Payroll period is closed") — so the rule is not "redact everything":
//
//   passes through   SQLSTATE P0001 (a plain `RAISE EXCEPTION '<text>'`, the app's "this text is for the user"
//                    channel — see lib/post-proposals/actions.ts friendlyRpcError) and the app's own codes:
//                    EWT## (EWT01 = "business rule, do not retry"; EWT03 = the request changed while the call waited and EWT04 =
//                    the target store was busy, retry, both raised by materialize_one_request and mapped to fixed sentences in
//                    lib/guard-requests/materialize-errors.ts) and SG### (store groups, mapped in
//                    lib/store-groups/errors.ts).
//   everything else  → the caller's fixed, action-specific `fallback`, plus a breadcrumb carrying the SQLSTATE
//                    only (never the message text), so a redaction is still traceable in Sentry.
//
// A network failure resolves as `{ error, status: 0 }` with an empty code, so it lands in the second bucket too.
//
// SERVER ONLY. The breadcrumb goes straight to `@sentry/nextjs` like lib/rate-limit/check.ts. Do NOT use
// `addBreadcrumbLazy` from lib/monitoring/sentry-lazy here: that module is the browser SDK's lazy loader, its
// callbacks are drained only by `loadSentry()`, which nothing calls on the server — every call would leak a
// closure and record nothing.
import 'server-only'
import * as Sentry from '@sentry/nextjs'
import { retiredRefMessage } from '@/lib/storage/retired-ref-error'

// The app's own SQLSTATEs, raised with user-facing text. Every custom ERRCODE in supabase/migrations must be
// matched here or listed in REDACTED_CUSTOM_CODES — lib/supabase/__tests__/user-facing-error-census.test.ts reds
// on a new, unclassified one (controller ruling R1).
export const APP_CODE = /^(EWT\d\d|EWL\d\d|SG\d{3})$/

// Custom SQLSTATEs deliberately NOT passed through (their text is developer-facing or has its own mapper).
// Add `'CODE', // why` here when a migration introduces one.
export const REDACTED_CUSTOM_CODES: ReadonlySet<string> = new Set<string>([
  'SP001', // sa_payroll_apply_day_reviews: payroll no longer pending — day-review-actions.ts applyError() maps it to fixed copy
  'SP002', // sa_payroll_apply_day_reviews: payroll DMC not found — same mapper, fixed copy
  'GM001', // gm_revert_request_restoring_guard: request not in expected state — internal sentinel caught in the same function and returned as a {status:'conflict'} reply; its developer-facing message never reaches a client
  'EWD01', // sa_save_dmc: the hours changed under the save ("stale") — printFinalSaDmc retries once, then shows its own fixed copy; the SQL text never reaches a client
  'EWD02', // dmc_attach_signed_scan (20270120150000): a used submission id came back with another file, signer or date — lib/dmc/signed-scan-attach.ts maps it to reason 'mismatch' and both actions show SIGNED_SCAN_MSG.mismatch
  'EWS01', // guard_soundoffs one-store trigger (20270105110100): a save would put a guard at two stores on one day — every writer maps it to a fixed sentence (lib/soundoff/one-store-per-day.ts oneStoreDbMessage)
  'EWS02', // guard_soundoffs_open_start_check (20270123100100): a guard's own Start while an earlier Start of theirs has no End — submitGuardSoundoffImpl maps it to the open-session answer (isOpenStartViolation); the staff backfill writer (edit_reason_code set, SA or admin tier) and service-role inserts are not judged by it; createGuardSoundoffAsSA still maps a residual EWS02 to fixed copy
  'EWS03', // guard_soundoffs_open_start_check End branch (20270125090000, #3241): an own End with no live open Start (no_open_start), whose Start is no longer the open one (open_start_changed), stamped at or before its Start (end_not_after_start) or paired by the DTR with a later Start staff filed (later_start_by_staff) — submitGuardSoundoffImpl maps all four to fixed copy (isNoOpenStartViolation / isOpenStartChangedViolation / isEndNotAfterStartViolation / isLaterStartByStaffViolation); createGuardSoundoffAsSA maps a residual one the same way
  'EWS04', // guard_soundoffs_replace_day (20270219100500, #3554): a guard's second own Start on a work date that already has an End — end_replace_day_confirm (the first stint can be replaced on the guard's confirmation: the app shows a confirm dialog) or day_already_ended (window passed, a report linked, staff-filed End: fixed copy) — submitGuardSoundoffImpl maps both to fixed copy, never the raw text
  'EWA01', // guard_profile_activation_self_signup (20270127100000, #3361 R1-F1): a profile moved to 'active' while its Auth login carries the self sign-up marker (activation_self_signup_refused) — setUserAdminRoles maps it to the unsafe-login sentence (UNSAFE_LOGIN_GRANT_MESSAGE)
  'EWA02', // same trigger (#3361 R1-B2): the marker could not be shown because the Auth email went blank (activation_self_signup_unverified) — setUserAdminRoles maps it to the "could not be verified, try again" sentence (UNVERIFIED_LOGIN_GRANT_MESSAGE), never the delete advice
  'EWR01', // extension / undertime report trigger (20270105110500): the report names a post its sound-off has left — submitGuardSoundoffImpl answers every report-insert failure with one fixed sentence
  'EWR02', // same trigger (20270115100000 #2713, 20270122100100 #2782): an UPDATE re-pointing a claim to another sound-off or clearing its link while the sound-off exists — no app code updates soundoff_id, so it only reaches a direct API write and is redacted
  'EWI01', // begin_roster_import_run (20270216100100): the previous roster import run did not finish ok — called only by the owner's import runner with the service role, which prints its own plain message (scripts/reseed_import_run.py); no app code or user session reaches it
  'EWR03', // guard_soundoffs_end_report (20270126110100, R1-B1/B2/B3): a self-filed End whose hours need a report carried no usable one (end_report_missing), or the report written with the End failed (end_report_failed) — submitGuardSoundoffImpl maps both to fixed sentences (isEndReportMissingViolation / isEndReportFailedViolation)
  'TS001', // timesheet_save_days (20270402100200): a save in a checked half month would raise a shift above its order — internal sentinel, raised without text and caught in the same function to take its writes back; the caller gets {status:'refused', why:'over_order'}
  'EWH01', // supervisor tab writes (20270328110100): a refusal raised to undo a partly written save — caught in the same function and returned as its {result} word; it never reaches a client
  'EWK01', // training_switch_retro_hard (20270414100000): a refusal raised to roll back the seeded settings — caught in the same function, which returns false; it never reaches a client
])

// Custom SQLSTATEs with their OWN fixed-text mapper (the exception text is developer-facing): the storage retirement protocol's
// EW410 / EW411 -> lib/storage/retired-ref-error.ts. userFacingDbError applies it first, so every writer that already routes its
// error through userFacingDbError (or writeFailure) shows the fixed sentence without a per-site edit.
export const MAPPED_CUSTOM_CODES: ReadonlySet<string> = new Set<string>(['EW410', 'EW411'])

export function userFacingDbError(
  error: { code?: string; message?: string } | null | undefined,
  fallback: string,
): string {
  if (!error) return fallback
  const retired = retiredRefMessage(error)
  if (retired) return retired
  const code = typeof error.code === 'string' ? error.code : ''
  const message = typeof error.message === 'string' ? error.message.trim() : ''
  if (message && (code === 'P0001' || APP_CODE.test(code))) return message
  try {
    Sentry.addBreadcrumb({ category: 'db.error.redacted', message: code || 'unknown', level: 'warning' })
  } catch {
    // Best-effort — this runs on an error path and must never turn a redaction into a throw.
  }
  return fallback
}
