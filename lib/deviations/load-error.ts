/**
 * Failure bookkeeping for the deviation loaders.
 *
 * Every deviation surface (SA Non-Compliance, the per-guard Deviations panel,
 * the Duty Pattern panel) is built from several independent reads whose result
 * was historically taken as `data ?? []`. That collapses "this query failed"
 * into "there is nothing here", which is how the McDonald's Non-Compliance
 * page could render every section as a confident `0` while the underlying
 * `non_compliance_load` RPC was hitting the statement timeout — a complete
 * page, a complete lie.
 *
 * The rule these helpers exist to enforce:
 *
 *   an empty list is only ever reported as "none" when nothing errored.
 *
 * A tracker collects the failures as the loader goes, marking each source
 * `fatal` (it feeds the deviation lists, so the counts are now unknowable) or
 * not (it only decorates rows — names, notes, SA attribution — so the counts
 * still stand and the page degrades instead of lying). The loader returns
 * `failure()`; the UI renders {@link describeLoadFailure} and, when fatal,
 * swaps its "nothing found" empty states for "couldn't load".
 */
import { logSlug } from '@/lib/monitoring/log-slug'


/** What went wrong during a deviation load. `null` means everything succeeded. */
export type DeviationLoadFailure = {
  /** Human-readable names of the reads that failed, in the order they failed. */
  sources: string[]
  /**
   * True when at least one failed source feeds the deviation rows themselves.
   * The caller's lists are then incomplete-of-unknown-size: render "couldn't
   * load", never "no deviations".
   */
  fatal: boolean
  /**
   * True when the first failure looks like the query ran out of time rather
   * than being rejected. Drives the "try a shorter period" wording, which is
   * only useful advice when time was the problem.
   */
  timedOut: boolean
  /** First error message seen, for the banner's details line and the log. */
  detail: string | null
}

/**
 * Postgres `statement_timeout`; PostgREST forwards the SQLSTATE verbatim.
 * The message match is the belt-and-braces arm for wrappers that keep the
 * text but drop the code (PostgREST's own 504 mapping, edge proxies).
 */
export function isStatementTimeout(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const e = error as { code?: unknown; message?: unknown; name?: unknown }
  if (e.code === '57014') return true
  const message = typeof e.message === 'string' ? e.message : ''
  if (/statement timeout|canceling statement due to/i.test(message)) return true
  // supabase-js runs on fetch: an aborted request surfaces as an AbortError /
  // TimeoutError long before Postgres gets to complain.
  if (e.name === 'AbortError' || e.name === 'TimeoutError') return true
  return /\btimed? ?out\b/i.test(message)
}

/** Best-effort message for an unknown throwable or PostgrestError. */
export function errorMessage(error: unknown): string {
  if (!error) return 'Unknown error'
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (typeof error === 'object') {
    const e = error as { message?: unknown; details?: unknown; code?: unknown }
    if (typeof e.message === 'string' && e.message) return e.message
    if (typeof e.details === 'string' && e.details) return e.details
    if (typeof e.code === 'string' && e.code) return `error ${e.code}`
  }
  return String(error)
}

export type LoadErrorTracker = {
  /**
   * Record `error` (a PostgrestError, a thrown value, or a falsy non-error)
   * against a named source. Returns true when there really was an error, so
   * call sites can branch: `if (track.note('streaks', error, { fatal: true })) …`
   */
  note(
    source: string,
    error: unknown,
    /** `logSource`: a constant to log in place of a `source` that carries data (e.g. a client name). */
    opts?: { fatal?: boolean; logSource?: string },
  ): boolean
  /** The accumulated failure, or `null` when nothing was recorded. */
  failure(): DeviationLoadFailure | null
}

/**
 * @param scope log prefix, e.g. `noncompliance` → `[noncompliance] streaks failed`.
 */
export function createLoadErrorTracker(scope: string): LoadErrorTracker {
  const sources: string[] = []
  let fatal = false
  let timedOut = false
  let detail: string | null = null

  return {
    note(source, error, opts) {
      if (!error) return false
      if (!sources.includes(source)) sources.push(source)
      if (opts?.fatal) fatal = true
      // Only the FIRST failure sets the wording: a timeout that cascades into
      // downstream "no rows" noise shouldn't be relabelled by the noise.
      if (detail === null) {
        timedOut = isStatementTimeout(error)
        detail = errorMessage(error)
      } else if (isStatementTimeout(error)) {
        timedOut = true
      }
      console.error('[deviations] load failed', { scope, source: logSlug(opts?.logSource ?? source), error })
      return true
    },
    failure() {
      if (sources.length === 0) return null
      return { sources, fatal, timedOut, detail }
    },
  }
}

export type LoadFailureCopy = {
  title: string
  body: string
  /** Whether the UI should offer a "try a shorter period" shortcut. */
  offerShorterPeriod: boolean
}

/** Banner wording for a failure. Amber, non-fatal tone — see ConnectionErrorCard. */
export function describeLoadFailure(failure: DeviationLoadFailure): LoadFailureCopy {
  if (!failure.fatal) {
    return {
      title: 'Some details are missing',
      body:
        'The deviations below are complete, but part of the supporting data ' +
        "(names, notes or the SA in charge) didn't load. Reload to fill them in.",
      offerShorterPeriod: false,
    }
  }
  if (failure.timedOut) {
    return {
      title: 'This period was too large to load',
      body:
        'The database ran out of time before it finished, so nothing below is ' +
        'a real count. Try a shorter period, or narrow to one detachment.',
      offerShorterPeriod: true,
    }
  }
  return {
    title: "Couldn't load the deviations",
    body:
      'The data behind this page failed to load, so the counts below are not ' +
      'reliable — they are not zeros. Reload, and try a shorter period if it ' +
      'keeps happening.',
    offerShorterPeriod: true,
  }
}

/**
 * Empty-state text for a list whose source failed. Callers pass their normal
 * "nothing found" copy and get it back unchanged when nothing went wrong, so
 * a table can never claim "none" off the back of a failed read.
 */
export function emptyTextFor(
  failure: DeviationLoadFailure | null | undefined,
  emptyText: string,
): string {
  return failure?.fatal ? "Couldn't load — this is not a zero." : emptyText
}
