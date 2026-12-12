// lib/dar/db-error.ts
//
// Turn a PostgREST / Postgres error into something a supervisor standing on a
// phone can act on.
//
// Why this exists: `performDarSubmit` used to return `error.message` verbatim,
// so on 2026-09-11 a supervisor at Inoza Tower tapped Submit and was shown
//
//     invalid input syntax for type timestamp with time zone: "07:00"
//
// which violates invariant #7 (never expose raw database errors) and told them
// nothing about what to do. The underlying cause is fixed at the write path —
// see `normalizeTimeForSave` in pht-time.ts, now applied in `buildRows` and
// `saveDarEntry` — but the mapping stays as the backstop: the next unmapped
// class of failure should still read like a sentence, not a stack trace.
//
// The raw error is console.error'd so it is still recoverable from the server
// logs; only the user-facing string is sanitised.

import { RETIRED_REF_TEXT, RETIRED_REF_RETRY_TEXT } from '@/lib/storage/retired-ref-error'
import { formatDatePHT } from '@/lib/datetime/pht'
import { OWN_DAR_LINE_REFUSED, isOwnDarRefusedError } from '@/lib/dtr/own-record'

type DbErrorish = {
  code?: string | null
  message?: string | null
  details?: string | null
  hint?: string | null
} | null | undefined

/** The user-facing copy for a deadlock (40P01) that survived every retry: never the raw "deadlock detected". */
export const DEADLOCK_BUSY_TEXT = 'Another save was running at the same moment. Please try again.'

/** Fallback shown when the SQLSTATE is one we have not met yet. */
const GENERIC = 'Could not save this report. Please try again — if it keeps failing, take a screenshot and tell the office.'

const BY_SQLSTATE: Record<string, string> = {
  // 22007 / 22P02 — a value did not parse as its column type. Historically a
  // bare 'HH:MM' schedule pre-fill reaching a timestamptz column.
  '22007': 'One of the times on this report is not in a valid format. Reopen the affected post, pick the time again, and submit.',
  '22P02': 'One of the values on this report is not in a valid format. Reopen the affected post, re-enter it, and submit.',
  // 23502 not-null, 23503 FK, 23505 unique, 23514 check
  '23502': 'This report is missing a required value. Reload the page and fill in every post before submitting.',
  '23503': 'A guard or post on this report no longer exists. Reload the page and try again.',
  '23505': 'This report was already saved by someone else. Reload the page to see the current version.',
  '23514': 'One of the values on this report is not allowed. Reload the page and try again.',
  // 42501 — RLS / privilege.
  '42501': 'You do not have permission to write this report for this detachment.',
  // 40001 — serialization failure / optimistic lock. Callers that can recover
  // handle this before reaching here; this is the message when they cannot.
  '40001': 'Someone else edited this report while you were working on it. Reload the page and try again.',
  // 40P01 — deadlock: two saves touched the same guard-day in opposite order and this one lost (the data is still correct).
  // The writers retry (withDeadlockRetry, 3 tries in all); this is the message when the last try loses too.
  '40P01': DEADLOCK_BUSY_TEXT,
  // 55P03 — lock not available: the move's NOWAIT lock on the other site's line met a save in flight. Retried once like 40P01.
  '55P03': 'Another save was running at the same moment. Please try again.',
  // 57014 — statement timeout.
  '57014': 'The save timed out. Check your signal and try again.',
  // EW410 / EW411 — the storage retirement protocol (lib/storage/retired-ref-error.ts).
  EW410: RETIRED_REF_TEXT,
  EW411: RETIRED_REF_RETRY_TEXT,
}

/**
 * EWT03 (the claims trigger): the office already decided this guard counts at another site for the day, so this report may not claim them
 * again. The trigger's DETAIL carries { guard_name, site_name, work_date } as JSON; anything unreadable falls back to the same sentence unnamed.
 */
function decidedClaimMessage(details: string | null | undefined): string {
  let d: { guard_name?: unknown; site_name?: unknown; work_date?: unknown } = {}
  try { d = JSON.parse(details ?? '{}') ?? {} } catch { d = {} }
  const text = (v: unknown, fallback: string) => (typeof v === 'string' && v.trim() ? v : fallback)
  return `The office decided ${text(d.guard_name, 'a guard on this report')} counts at ${text(d.site_name, 'another site')} on ${text(d.work_date, 'this date')}. Take the guard off this report or call the office.`
}

type Detail = Record<string, unknown>
function parseDetail(details: string | null | undefined): Detail {
  try { const d = JSON.parse(details ?? '{}'); return d && typeof d === 'object' ? d as Detail : {} } catch { return {} }
}
const word = (v: unknown, fallback: string) => (typeof v === 'string' && v.trim() ? v : fallback)
const dayText = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? formatDatePHT(v) : 'that day')

/**
 * EWT04 (the move): the office moved the guard to this site, but a site whose pay the move changes has a closed payroll period for the day
 * and nobody has pressed "Allow the move" yet. The DETAIL carries { guard_name, closed_site_name, work_date, clash_id }.
 * A supervisor is told to take the guard off or call the office; an admin is told where the button is.
 */
function closedMoveMessage(details: string | null | undefined, isAdmin: boolean): string {
  const d = parseDetail(details)
  const guard = word(d.guard_name, 'a guard on this report')
  const site = word(d.closed_site_name, 'a site')
  const day = dayText(d.work_date)
  if (isAdmin) {
    return `The office moved ${guard} to this site for ${day}, but ${site}'s payroll for ${day} is closed. Press Allow the move on Guards on two reports (DAR dashboard), then submit again.`
  }
  return `The office moved ${guard} to this site for ${day}, but ${site}'s payroll for that day is closed, so the office has to allow it first. Take ${guard} off to submit the rest, or call the office.`
}

/**
 * EWT05 (the move): the guard moves to this site only with their times. The DETAIL carries { guard_name, holder_site_name, work_date,
 * needs: 'time_in' | 'time_out' }.
 */
function incompleteMoveMessage(details: string | null | undefined): string {
  const d = parseDetail(details)
  const guard = word(d.guard_name, 'a guard on this report')
  const from = word(d.holder_site_name, 'another site')
  const needs = d.needs === 'time_out' ? 'time out' : 'time in'
  return `${guard} moves to this site from ${from} only with their times. Enter ${guard}'s ${needs}, or take them off to submit the rest.`
}

/**
 * Map a supabase-js error to a short, actionable, user-facing message.
 *
 * @param error   the `{ error }` half of a supabase-js result (it RETURNS
 *                errors rather than throwing — see the project invariants).
 * @param context a short tag for the server log, e.g. 'performDarSubmit'.
 * @param opts    `isAdmin`: the writer is an admin (EWT04 then names the Allow button instead of "call the office").
 */
export function darWriteErrorMessage(error: DbErrorish, context: string, opts: { isAdmin?: boolean } = {}): string {
  if (!error) return GENERIC
  // A network failure resolves as `{ error, status: 0 }` rather than throwing.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if ((error as any).status === 0) {
    console.error('[dar-write] network failure', { context, error })
    return 'Could not reach the server. Check your signal and try again — nothing was saved.'
  }
  const code = error.code ?? ''
  // The claims refusals carry a guard's and a site's name in the DETAIL: the log gets the code and the context only.
  if (code === 'EWT03' || code === 'EWT04' || code === 'EWT05') {
    console.error('[dar-write] claim refusal', { context, code })
  } else {
    console.error('[dar-write] db error', {
      context,
      code: error.code, message: error.message, details: error.details, hint: error.hint,
    })
  }
  // #3259: the database's own-line refusal. Since the owner's 2026-12-09 decision a supervisor may save their own DAR line in an open period; the trigger now raises this only for a closed one
  // (20270126100100). Before that migration is applied the old trigger refuses every own line with the same message, so the sentence stays true for the closed-period case.
  // resolve_dtr_conflict raises the same message for the DMC resolver, whose own caller (lib/dmc/resolve-conflict.ts) maps it to its own sentence.
  if (isOwnDarRefusedError(error)) return OWN_DAR_LINE_REFUSED
  if (code === 'EWT03') return decidedClaimMessage(error.details)
  if (code === 'EWT04') return closedMoveMessage(error.details, opts.isAdmin === true)
  if (code === 'EWT05') return incompleteMoveMessage(error.details)
  if (code && BY_SQLSTATE[code]) return BY_SQLSTATE[code]
  return GENERIC
}

/** Backoff before repeat n (1-based): jittered, 50-150 ms then 150-400 ms. */
const BACKOFF_MS: ReadonlyArray<readonly [number, number]> = [[50, 150], [150, 400]]
/** Total tries for a 40P01 (the first run plus two repeats). */
const DEADLOCK_ATTEMPTS = 3

export type DeadlockRetryOptions = {
  /** Call-site name for the `dtr_deadlock_retry` log line (the collision counter). */
  label?: string
  /** Retry 40P01 only: a request whose 55P03 (lock wait) is already handled by the caller keeps that handling. */
  deadlockOnly?: boolean
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function logRetry(label: string, attempt: number, code: string, outcome: 'retry' | 'gave_up') {
  // One grep-able line per retry / give-up (Vercel logs): the count of these is how often saves collide.
  console.warn('[dtr_deadlock_retry]', { label, attempt, code, outcome })
}

/**
 * Run ONE database request; if Postgres picked it as a deadlock victim (40P01) run it again, up to 3 tries in all with a jittered
 * wait between them. The loser's transaction is rolled back whole, so repeating the one request is safe (uploads, audit rows and
 * notifications around it stay outside `run`). A 55P03 (the move's NOWAIT lock was busy) is repeated ONCE, immediately, as before.
 * When the last try still fails, the ORIGINAL error result is returned as is (mapped to the try-again copy above). Each retry and
 * each give-up logs one `dtr_deadlock_retry` line with `label`, the attempt that failed and the outcome.
 */
export async function withDeadlockRetry<T extends { error?: DbErrorish }>(
  run: () => PromiseLike<T>,
  opts: string | DeadlockRetryOptions = {},
): Promise<T> {
  const { label = 'unlabelled', deadlockOnly = false } = typeof opts === 'string' ? { label: opts } : opts
  let res = await run()
  for (let attempt = 1; ; attempt++) {
    const code = res.error?.code
    const retryable = code === '40P01' ? attempt < DEADLOCK_ATTEMPTS : code === '55P03' && !deadlockOnly && attempt < 2
    if (!retryable) {
      if (code === '40P01') logRetry(label, attempt, code, 'gave_up')
      return res
    }
    logRetry(label, attempt, code as string, 'retry')
    if (code === '40P01') {
      const [lo, hi] = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length) - 1]
      await sleep(lo + Math.random() * (hi - lo))
    }
    res = await run()
  }
}
