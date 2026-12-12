// lib/db-health/rollback-ratio.ts
//
// Decide whether the database's transaction ROLLBACK RATIO deserves an alert.
//
// WHY THIS EXISTS. From 2026-09-04 to 2026-09-10, 98.5% of every transaction on
// production was a rolled-back one — 304.6M rollbacks against 4.8M commits — for
// SIX DAYS, and nothing said so. It was found because someone went looking at a
// CPU graph. The ratio is one cheap number and it was screaming the whole time.
// See docs/ship-reports/2026-09-11-dar-conflict-storm-audit-review.html.
//
// `pg_stat_database.xact_commit` / `xact_rollback` are CUMULATIVE counters, and
// `stats_reset` is null on this database (never reset), so a single read says
// nothing about *now* — it is dominated by whatever happened historically. A
// RATE needs two samples, which is why the cron persists the previous one and
// this module compares them.
//
// REPLICATION TALLY (issue #2410). Supabase Realtime keeps a logical-replication walsender
// connected. Logical decoding ends every decoded transaction with an abort, and on PG 17 the
// walsender flushes those counts into pg_stat_database.xact_rollback only when it EXITS, so a
// session that ran for hours puts hours of rollbacks into ONE hourly window: a false "ratio" alert
// a few times a week. While it is connected, rollbacks barely move, and the tally is at most the
// xids consumed while it was connected. So the cron records each walsender with the xid counter
// (xmax) at the sample before it started; when one has gone by the next sample, that many xids
// are set aside (the "allowance") before the ratio, the floor and the flood check.
// The allowance is capped twice, so a real storm cannot inflate its own cover: (1) per session, by
// the COMMITS since it started as well as the xids (every decoded transaction is a committed one,
// and a write-then-rollback storm raises xids but not commits); (2) in total, by the rollbacks NOT
// explained by explicit ROLLBACK/ABORT statements (raw delta - the per-role pg_stat_statements deltas; no extra
// cap only when pg_stat_statements is unavailable). That cap is only safe when the explicit count is exact, so it
// is used only when both samples share the same statement reset and eviction counter and no role's count went
// down. Otherwise (a reset, an eviction or a detectable partial reset in between, or a sample that saw one
// during its own scan: reported unavailable with a non-null dealloc) the in-window explicit count is
// unknowable in both directions: NOTHING is set aside and that window behaves as before the allowance existed (it
// may false-alarm on a Realtime disconnect instead of hiding a flood). Measured 2026-12-01 on prod:
// pg_stat_statements held 524 of 5,000 entries with dealloc 0, so these windows are rare.
// Explicit ROLLBACKs are never set aside.
// Known limits: the masking covers only the window a session ends in, and within it up to those
// caps (a real flood that is still going fires the next hour, with nothing set aside); a session
// that starts and ends between two samples is never seen (its tally is under one hour of xids; #2767 measured it at
// ~5% of the window's commits, closed with no change);
// the base of a session first seen when prev had no walsender list is unknown, so it is reported
// as untracked, not set aside; a per-user/per-query pg_stat_statements reset whose count climbs back above its
// previous value moves neither stats_reset nor dealloc, so it is not detectable (needs elevated privilege; rare).
//
// Pure on purpose: the thresholds are the whole judgement, so they get tests
// rather than a code review of a cron route.

/** One reading of the cumulative counters. */
export type TxnSample = {
  /** ISO timestamp of the reading. */
  at: string
  commits: number
  rollbacks: number
  /** `pg_stat_database.stats_reset`; null when the counters were never reset. */
  statsReset: string | null
  /**
   * Who rolled back, from public.db_txn_rollback_breakdown(). Optional: samples stored before
   * that function existed, and hours where the RPC failed, have none.
   */
  breakdown?: RollbackBreakdown | null
}

/** One logical-replication walsender on this database, as seen at a sample. */
export type Walsender = {
  pid: number
  /**
   * pg_stat_activity.backend_start. Without pg_read_all_stats another role's walsender row has a NULL
   * backend_type too, so the RPC filters it out and lists nothing; null here is defensive only.
   */
  backendStart: string | null
  appName: string | null
  /**
   * The xid counter (xmax) at the sample taken BEFORE this session was first seen: an upper bound on
   * where it started. null = start not tracked (first run after deploy, or no previous list).
   * Filled in by trackWalsenders(); the RPC itself does not know it.
   */
  xmaxBase: number | null
  /**
   * The cumulative commit count at the same sample as xmaxBase (set exactly when xmaxBase is set):
   * caps the session's allowance, because a rollback storm raises xids but not commits.
   */
  commitsBase: number | null
}

/** One reading of the per-role explicit ROLLBACK/ABORT counts and the session-abort counters. */
export type RollbackBreakdown = {
  /** False when pg_stat_statements is missing or unreadable (local stack, CI). */
  statementsAvailable: boolean
  /** `pg_stat_statements_info.stats_reset`; a different value means the per-role counts restarted. */
  statementsReset: string | null
  /** `pg_stat_statements_info.dealloc`; a change means entries were evicted, so a role's count may have restarted at 0. */
  statementsDealloc: number | null
  /** Cumulative explicit ROLLBACK/ABORT calls per database role (never ROLLBACK TO SAVEPOINT). */
  byRole: Record<string, number>
  sessionsAbandoned: number
  sessionsFatal: number
  sessionsKilled: number
  /** pg_snapshot_xmax(pg_current_snapshot()) at the reading; null when absent (older sample / RPC). */
  xmax?: number | null
  /** Walsenders connected at the reading; null = unknown (older sample / RPC), [] = none. */
  walsenders?: Walsender[] | null
}

// ── Thresholds ──────────────────────────────────────────────────────────────
// Sized against measured reality rather than intuition. Normal operation,
// measured over 83 minutes on 2026-09-11: 280 rollbacks against 15,785 commits
// = 1.74%, roughly 200 rollbacks/hour. The incident ran at 98.5% and ~360,000
// rollbacks/hour.

/** Ratio that trips the alarm. 1.74% normal → ~11x headroom; 98.5% incident → ~5x margin. */
export const RATIO_PCT = 20

/**
 * Floor that must be crossed alongside the ratio. Exists only so a near-idle
 * database cannot alarm on a handful of rollbacks being a high *percentage* of
 * almost no traffic — the ratio is the real discriminator.
 */
export const MIN_ROLLBACKS = 500

/**
 * Raw volume that alarms on its own, whatever the ratio. Catches a flood that
 * somehow kept commits climbing alongside it — 50k/hour is 250x normal and
 * still 7x below what the incident produced.
 */
export const FLOOD_ROLLBACKS = 50_000

export type RollbackVerdict = {
  fire: boolean
  reason: 'first-sample' | 'counters-reset' | 'below-threshold' | 'ratio' | 'flood'
  /** null only when there is nothing to compare against. */
  ratioPct: number | null
  /**
   * The rollback delta the decision was made on: the raw delta minus the replication allowance.
   * The copy, the ratio and the payload all use this one.
   */
  rollbackDelta: number
  /** The raw xact_rollback delta, before the allowance. */
  rawRollbackDelta: number
  /** Rollbacks set aside as the Realtime replication session's tally (0 when none). */
  replicationAllowance: number
  /** Walsender sessions that were connected last sample and are gone now. */
  replicationSessionsEnded: number
  /** Of those, the ones whose start was not tracked, so nothing could be set aside for them. */
  replicationSessionsUntracked: number
  /**
   * True when a replication tally existed but nothing was set aside because pg_stat_statements was reset or
   * trimmed between the samples, so the explicit ROLLBACK count could not be trusted.
   */
  replicationWithheld: boolean
  commitDelta: number
  /** Elapsed minutes between the samples, rounded. */
  minutes: number
}

const sameSession = (a: Walsender, b: Walsender) => a.pid === b.pid && a.backendStart === b.backendStart

/**
 * The current sample's walsender list with each session's `xmaxBase`. A session seen in prev keeps
 * prev's base; a new one gets prev.xmax (it started after prev was taken, so this over-estimates its
 * xids by at most one window: deliberately generous) provided prev's list and xmax were known;
 * otherwise null. Returns null when the current reading has no list at all ("unknown" is not "none").
 */
export function trackWalsenders(prev: TxnSample | null, now: TxnSample): Walsender[] | null {
  const current = now.breakdown?.walsenders
  if (!current) return null
  const before = prev?.breakdown?.walsenders ?? null
  const prevXmax = prev?.breakdown?.xmax ?? null
  return current.map((w) => {
    const seen = before?.find((p) => sameSession(p, w))
    if (seen) return { ...w, xmaxBase: seen.xmaxBase, commitsBase: seen.commitsBase }
    const known = before !== null && prevXmax !== null && prev !== null
    return { ...w, xmaxBase: known ? prevXmax : null, commitsBase: known ? prev.commits : null }
  })
}

type ReplicationTally = { allowance: number; ended: number; untracked: number }

/**
 * Rollbacks to set aside for walsender sessions that ended between the two samples: for each, the lesser
 * of the xids and the commits consumed since it started (never negative). An ended session with no known
 * base adds nothing and is counted as untracked.
 */
export function replicationTally(prev: TxnSample | null, now: TxnSample): ReplicationTally {
  const before = prev?.breakdown?.walsenders
  const current = now.breakdown?.walsenders
  const xmaxNow = now.breakdown?.xmax ?? null
  if (!before || !current) return { allowance: 0, ended: 0, untracked: 0 }
  let allowance = 0
  let ended = 0
  let untracked = 0
  for (const w of before) {
    if (current.some((c) => sameSession(c, w))) continue
    ended++
    if (w.xmaxBase === null || w.commitsBase === null || xmaxNow === null) {
      untracked++
      continue
    }
    allowance += Math.max(0, Math.min(xmaxNow - w.xmaxBase, now.commits - w.commitsBase))
  }
  return { allowance, ended, untracked }
}

function minutesBetween(fromIso: string, toIso: string): number {
  const ms = new Date(toIso).getTime() - new Date(fromIso).getTime()
  if (!Number.isFinite(ms) || ms <= 0) return 0
  return Math.round(ms / 60_000)
}

/**
 * The in-window count of explicit ROLLBACK/ABORT calls, summed over roles; null when it is not exact: a statement
 * reset or eviction in between, or any role's count went down (a partial eviction or a per-user reset). Own-property
 * reads only: a role named `constructor` must not resolve to an inherited member; a non-finite count is 0.
 */
function exactExplicitRollbacks(pb: RollbackBreakdown, nb: RollbackBreakdown): number | null {
  if (pb.statementsReset !== nb.statementsReset) return null
  if (pb.statementsDealloc === null || pb.statementsDealloc !== nb.statementsDealloc) return null
  const own = (o: Record<string, number>, k: string) => {
    const v = Object.hasOwn(o, k) ? o[k] : 0
    return Number.isFinite(v) ? v : 0
  }
  let explicit = 0
  for (const role of new Set([...Object.keys(pb.byRole), ...Object.keys(nb.byRole)])) {
    const d = own(nb.byRole, role) - own(pb.byRole, role)
    if (d < 0) return null
    explicit += d
  }
  return explicit
}

/**
 * Compare the previous sample with the current one.
 *
 * The rollback delta is reduced by the replication allowance first (see REPLICATION TALLY above);
 * every threshold is unchanged.
 *
 * Never fires on the first run (nothing to compare) or across a counter reset —
 * a restarted/reset stats collector makes the deltas meaningless, and inventing
 * an alarm out of that is how a monitor teaches people to ignore it.
 */
export function decideRollbackAlert(prev: TxnSample | null, now: TxnSample): RollbackVerdict {
  if (!prev) {
    return {
      fire: false, reason: 'first-sample', ratioPct: null, rollbackDelta: 0, rawRollbackDelta: 0,
      replicationAllowance: 0, replicationSessionsEnded: 0, replicationSessionsUntracked: 0, replicationWithheld: false, commitDelta: 0, minutes: 0,
    }
  }

  const minutes = minutesBetween(prev.at, now.at)
  const rawRollbackDelta = now.rollbacks - prev.rollbacks
  const commitDelta = now.commits - prev.commits

  // Either the collector was reset, or we are reading a different database.
  // A negative delta means the same thing whether or not stats_reset moved.
  if (prev.statsReset !== now.statsReset || rawRollbackDelta < 0 || commitDelta < 0) {
    return {
      fire: false, reason: 'counters-reset', ratioPct: null, rollbackDelta: rawRollbackDelta, rawRollbackDelta,
      replicationAllowance: 0, replicationSessionsEnded: 0, replicationSessionsUntracked: 0, replicationWithheld: false, commitDelta, minutes,
    }
  }

  // Set aside the replication session's tally BEFORE the ratio, the floor and the flood check.
  const tally = replicationTally(prev, now)
  // Never more than the rollbacks no ROLLBACK/ABORT statement explains, and only when that explicit count is exact.
  // No cap when pg_stat_statements is truly unavailable (dealloc null) in either sample; nothing set aside when it is
  // available but the count cannot be trusted, or when the RPC saw a reset/eviction during its own scan (it then
  // reports unavailable but keeps a non-null dealloc). See the header.
  const pb = prev.breakdown
  const nb = now.breakdown
  let unexplained = Infinity
  let withheld = false
  const straddled = (b: RollbackBreakdown | null | undefined) => !!b && !b.statementsAvailable && b.statementsDealloc !== null
  if (straddled(pb) || straddled(nb)) {
    withheld = true
  } else if (pb?.statementsAvailable && nb?.statementsAvailable) {
    const explicit = exactExplicitRollbacks(pb, nb)
    if (explicit === null) withheld = true
    else unexplained = Math.max(0, rawRollbackDelta - explicit)
  }
  const replicationAllowance = withheld ? 0 : Math.min(tally.allowance, rawRollbackDelta, unexplained)
  const rollbackDelta = rawRollbackDelta - replicationAllowance
  const replication = {
    rawRollbackDelta,
    replicationAllowance,
    replicationSessionsEnded: tally.ended,
    replicationSessionsUntracked: tally.untracked,
    replicationWithheld: withheld && tally.allowance > 0,
  }

  const total = rollbackDelta + commitDelta
  const ratioPct = total === 0 ? 0 : (rollbackDelta / total) * 100

  if (rollbackDelta >= FLOOD_ROLLBACKS) {
    return { fire: true, reason: 'flood', ratioPct, rollbackDelta, ...replication, commitDelta, minutes }
  }
  if (ratioPct >= RATIO_PCT && rollbackDelta >= MIN_ROLLBACKS) {
    return { fire: true, reason: 'ratio', ratioPct, rollbackDelta, ...replication, commitDelta, minutes }
  }
  return { fire: false, reason: 'below-threshold', ratioPct, rollbackDelta, ...replication, commitDelta, minutes }
}

// ── Who rolled back ─────────────────────────────────────────────────────────

/** How many roles the alert names before folding the rest into "others". */
export const TOP_ROLES = 5

export type BreakdownDelta = {
  /** Roles with a non-zero delta, largest first, at most TOP_ROLES. */
  byRole: { role: string; delta: number }[]
  /** Sum of the roles that did not make the top list. */
  others: number
  /** Sum of every role's delta (explicit ROLLBACK/ABORT statements). */
  explicitTotal: number
  /**
   * xact_rollback delta minus the explicit statements: rollbacks that happened WITHOUT a
   * ROLLBACK statement (an errored statement or aborted transaction). Clamped at 0.
   */
  withoutStatement: number
  sessionsAbandoned: number
  sessionsFatal: number
  sessionsKilled: number
}

export type BreakdownOutcome = {
  breakdown: BreakdownDelta | null
  /** Plain-English reason the breakdown is missing; null when it is present. */
  reason: string | null
}

const skip = (reason: string): BreakdownOutcome => ({ breakdown: null, reason })

/**
 * Per-role delta between two samples. Declines (breakdown null, with a reason) rather than print
 * garbage: no previous breakdown (first run after deploy, or the RPC failed last hour), a
 * pg_stat_statements reset or entry eviction in between (the per-role counts restart from zero, so a delta would be
 * negative or wrong), pg_stat_statements unavailable, or any negative delta.
 */
export function computeBreakdownDelta(
  prev: TxnSample | null,
  now: TxnSample,
  rollbackDelta: number, // the ADJUSTED delta (verdict.rollbackDelta), so the replication tally is not "without a statement"
): BreakdownOutcome {
  const b = now.breakdown
  const p = prev?.breakdown
  if (!b) return skip('The per-role breakdown could not be read this hour.')
  if (!p) return skip('No per-role breakdown from the previous sample yet (it starts with the next hour).')
  if (!b.statementsAvailable || !p.statementsAvailable) {
    return skip('Per-role counts are unavailable: pg_stat_statements is not readable on this database.')
  }
  if (p.statementsReset !== b.statementsReset) {
    return skip('Per-role counts restarted between samples (pg_stat_statements was reset), so no per-role comparison.')
  }
  // An evicted-and-recreated entry restarts at 0 without a reset or a negative delta. A sample stored before
  // this field existed reads as null, so it declines once, exactly like a changed stats_reset.
  if (p.statementsDealloc !== b.statementsDealloc) {
    return skip('pg_stat_statements evicted entries between samples, so per-role counts may have restarted: no per-role comparison.')
  }

  const roles = new Set([...Object.keys(p.byRole), ...Object.keys(b.byRole)])
  const deltas: { role: string; delta: number }[] = []
  for (const role of roles) {
    // A role with no row last hour simply had no ROLLBACK then: its previous count is 0.
    const d = (b.byRole[role] ?? 0) - (p.byRole[role] ?? 0)
    if (!Number.isFinite(d) || d < 0) return skip('Per-role counts went backwards between samples, so no per-role comparison.')
    if (d > 0) deltas.push({ role, delta: d })
  }
  const sessions = [
    b.sessionsAbandoned - p.sessionsAbandoned,
    b.sessionsFatal - p.sessionsFatal,
    b.sessionsKilled - p.sessionsKilled,
  ]
  if (sessions.some((d) => !Number.isFinite(d) || d < 0)) {
    return skip('Session counters went backwards between samples, so no per-role comparison.')
  }

  deltas.sort((x, y) => y.delta - x.delta || x.role.localeCompare(y.role))
  const explicitTotal = deltas.reduce((a, x) => a + x.delta, 0)
  const top = deltas.slice(0, TOP_ROLES)
  return {
    reason: null,
    breakdown: {
      byRole: top,
      others: deltas.slice(TOP_ROLES).reduce((a, x) => a + x.delta, 0),
      explicitTotal,
      withoutStatement: Math.max(0, rollbackDelta - explicitTotal),
      sessionsAbandoned: sessions[0],
      sessionsFatal: sessions[1],
      sessionsKilled: sessions[2],
    },
  }
}

const pct = (n: number) => `${n.toFixed(1)}%`
const num = (n: number) => n.toLocaleString('en-PH')

/** The admin-notification copy. Separate from the decision so both are testable. */
export function buildRollbackAlertMessage(
  v: RollbackVerdict,
  outcome?: BreakdownOutcome,
): { title: string; body: string } {
  const window = v.minutes > 0 ? `the last ${v.minutes} min` : 'the last sampling window'
  const title =
    v.reason === 'flood'
      ? `Database rollback flood — ${num(v.rollbackDelta)} rolled-back transactions in ${window}`
      : `Database rollback ratio at ${pct(v.ratioPct ?? 0)}`

  const body = [
    `${num(v.rollbackDelta)} of ${num(v.rollbackDelta + v.commitDelta)} transactions rolled back in ${window} (${pct(v.ratioPct ?? 0)}).`,
    `Normal is under 2%. The threshold is ${RATIO_PCT}% sustained over ${num(MIN_ROLLBACKS)} rollbacks, or ${num(FLOOD_ROLLBACKS)} rollbacks outright.`,
    ...replicationLines(v),
    ...breakdownLines(outcome),
    '',
    'A high ratio means transactions are aborting rather than committing. The 2026-09-04 incident',
    'sat at 98.5% for six days: a function raised a retryable SQLSTATE (40001) and PostgREST',
    'retried it without bound, with no client attached.',
    '',
    'Where to look: pg_stat_database for the ratio, then pg_stat_activity for backends stuck in',
    'the same statement, then the Postgres logs grouped by SQLSTATE to name the failing query.',
  ].join('\n')

  return { title, body }
}

function replicationLines(v: RollbackVerdict): string[] {
  const lines: string[] = []
  if (v.replicationWithheld) {
    lines.push(
      '',
      "The Realtime replication connection disconnected in this window, but the database's statement statistics were reset or trimmed in between, so its rollbacks could not be told apart from real ones and nothing was set aside; part of this count may be theirs.",
    )
  }
  if (v.replicationAllowance > 0) {
    lines.push(
      '',
      `Set aside: ${num(v.replicationAllowance)} rollbacks reported by the Realtime replication connection when it disconnected (not real failures).`,
    )
  }
  if (v.replicationSessionsUntracked > 0) {
    if (lines.length === 0) lines.push('')
    lines.push(
      `${num(v.replicationSessionsUntracked)} replication connection(s) disconnected in this window but their start was not tracked, so nothing could be set aside for them; part of this count may be theirs.`,
    )
  }
  return lines
}

function breakdownLines(outcome?: BreakdownOutcome): string[] {
  if (!outcome) return []
  const b = outcome.breakdown
  if (!b) return ['', `Who rolled back: not available. ${outcome.reason ?? ''}`.trim()]
  const named = b.byRole.map((r) => `${r.role} ${num(r.delta)}`)
  if (b.others > 0) named.push(`others ${num(b.others)}`)
  return [
    '',
    `Who rolled back (explicit ROLLBACK/ABORT): ${named.length > 0 ? named.join(' · ') : 'none recorded'}`,
    '`authenticator` = API requests that hit a database error (the API sends ABORT after the error); a named role = that client itself sent ROLLBACK (deliberately, or cleaning up after an error).',
    `Ended with no ROLLBACK statement at all (autocommit errors, dropped connections): ${num(b.withoutStatement)}`,
    `Sessions abandoned +${num(b.sessionsAbandoned)}, fatal +${num(b.sessionsFatal)}, killed +${num(b.sessionsKilled)}`,
  ]
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function coerceBreakdown(
  statementsAvailable: unknown,
  statementsReset: unknown,
  statementsDealloc: unknown,
  byRole: unknown,
  abandoned: unknown,
  fatal: unknown,
  killed: unknown,
  xmax: unknown,
  walsenders: unknown,
  walsenderShape: 'rpc' | 'stored',
): RollbackBreakdown | null {
  if (!isRecord(byRole)) return null
  const roles: Record<string, number> = {}
  for (const [role, n] of Object.entries(byRole)) {
    // bigint comes back from PostgREST/jsonb as a number or a string: coerce either.
    const c = Number(n)
    if (!Number.isFinite(c)) return null
    roles[role] = c
  }
  const sess = [abandoned, fatal, killed].map(Number)
  if (sess.some((n) => !Number.isFinite(n))) return null
  return {
    statementsAvailable: statementsAvailable === true,
    statementsReset: typeof statementsReset === 'string' ? statementsReset : null,
    statementsDealloc: statementsDealloc === null || statementsDealloc === undefined || !Number.isFinite(Number(statementsDealloc)) ? null : Number(statementsDealloc),
    byRole: roles,
    sessionsAbandoned: sess[0],
    sessionsFatal: sess[1],
    sessionsKilled: sess[2],
    xmax: coerceXmax(xmax),
    walsenders: coerceWalsenders(walsenders, walsenderShape),
  }
}

function coerceXmax(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

/** null = unknown (key absent or malformed), [] = none. RPC rows are snake_case, stored rows camelCase. */
function coerceWalsenders(raw: unknown, shape: 'rpc' | 'stored'): Walsender[] | null {
  if (!Array.isArray(raw)) return null
  const out: Walsender[] = []
  for (const r of raw) {
    if (!isRecord(r)) return null
    const pid = Number(r.pid)
    if (r.pid === null || r.pid === undefined || !Number.isFinite(pid)) return null
    const start = shape === 'rpc' ? r.backend_start : r.backendStart
    const app = shape === 'rpc' ? r.application_name : r.appName
    out.push({
      pid,
      backendStart: typeof start === 'string' ? start : null,
      appName: typeof app === 'string' ? app : null,
      xmaxBase: shape === 'stored' ? coerceXmax(r.xmaxBase) : null,
      commitsBase: shape === 'stored' ? coerceXmax(r.commitsBase) : null,
    })
  }
  return out
}

/** Shape the `db_txn_rollback_breakdown()` jsonb (snake_case). null when it is not what we expect. */
export function breakdownFromRpc(raw: unknown): RollbackBreakdown | null {
  if (!isRecord(raw)) return null
  return coerceBreakdown(
    raw.statements_available,
    raw.statements_reset,
    raw.statements_dealloc,
    raw.by_role,
    raw.sessions_abandoned,
    raw.sessions_fatal,
    raw.sessions_killed,
    raw.xmax,
    raw.walsenders,
    'rpc',
  )
}

/** Read the breakdown back out of a stored sample. Old samples have none: that is null, not an error. */
export function parseStoredBreakdown(raw: unknown): RollbackBreakdown | null {
  if (!isRecord(raw)) return null
  return coerceBreakdown(
    raw.statementsAvailable,
    raw.statementsReset,
    raw.statementsDealloc,
    raw.byRole,
    raw.sessionsAbandoned,
    raw.sessionsFatal,
    raw.sessionsKilled,
    raw.xmax,
    raw.walsenders,
    'stored',
  )
}
