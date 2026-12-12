// app/dashboard/admin/human-resources/experience/backfill/data.ts
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { stintYears } from '@/lib/experience/backfill'
import { DATABLE_EXIT_REASONS, isUndatedExit } from '@/lib/experience/constants'

/**
 * The worklist covers two different missing-date shapes, which need different
 * columns, different validation and different write actions:
 *
 * - `prior_stint`  — an undated `legacy_array` marker: an earlier Eagle Watch
 *   stint of a still-employed reapplied guard. BOTH dates are missing and the
 *   stint must be shown to precede the guard's current stint.
 * - `undated_exit` — a terminal `xls_import` episode that has an exit date but
 *   no start date. Only the START is entered; the exit date is the upper bound.
 *   These are what the Experience page's exit-timing median has to withhold.
 *   Back-outs are EXCLUDED (DATABLE_EXIT_REASONS): a back-out never reported
 *   for duty, so there is no start date in any 201 file to recover — listing
 *   them (53 of 128 pending, measured 2026-08-13) sent HR hunting for dates
 *   that don't exist.
 */
export type BackfillKind = 'prior_stint' | 'undated_exit'

export type BackfillRow = {
  kind: BackfillKind
  episodeId: string
  employeeId: string
  name: string
  currentCode: string | null
  priorCode: string | null
  /** Current-stint start = employees.start_date (rehire-restart semantics). */
  currentStintStart: string | null
  detachment: string | null
  status: string
  tab: 'pending' | 'dated' | 'skipped'
  /** Dated tab only. */
  start: string | null
  end: string | null
  years: number | null
  /** Skipped tab only. */
  skipNote: string | null
  skippedAt: string | null
  /** `undated_exit` only — the recorded exit date and reason. */
  exitDate: string | null
  exitReason: string | null
  /**
   * `undated_exit` only. True when `exitDate` is the 2026-05-27 bulk-close
   * PLACEHOLDER rather than a real exit date. Dating the start still recovers
   * the stint's history, but it can never restore this exit to a month bucket,
   * so the row must not be presented as fixing the exit-timing median.
   */
  exitDateIsPlaceholder: boolean
}

export type KindCounts = {
  pending: number
  dated: number
  skipped: number
  recoveredYears: number
}

export type BackfillWorklist = {
  today: string
  rows: BackfillRow[]
  priorStint: KindCounts
  undatedExit: KindCounts
}

type RawEpisode = {
  id: string
  employee_id: string
  guard_code: string | null
  start_date: string | null
  end_date: string | null
  exit_reason: string | null
  source: string
  employees: {
    full_name: string | null
    guard_code: string | null
    status: string | null
    employee_type: string | null
    start_date: string | null
    detachments: { name: string } | null
  } | null
}

// The employees embed goes through the employee_id FK; employees itself has
// TWO detachment FKs, so the nested embed must name detachment_id explicitly
// (repo rule: bare detachments(name) throws PGRST201 on multi-FK parents).
const EPISODE_SELECT =
  'id, employee_id, guard_code, start_date, end_date, exit_reason, source, ' +
  'employees:employee_id(full_name, guard_code, status, employee_type, start_date, detachments:detachment_id(name))'

/** Dated undated-exits are found from the provenance side — see the migration
 *  comment for why `source` is deliberately NOT flipped for this kind, which
 *  leaves the ledger as the only way to tell a worklist-dated episode from one
 *  that arrived dated. `exit_start_backfills` has exactly one FK to episodes,
 *  so the bare embed is unambiguous. */
const DATED_EXIT_SELECT =
  `episode_id, start_date, note, dated_at, employee_employment_episodes(${EPISODE_SELECT})`

type DatedExitLedgerRow = {
  episode_id: string
  start_date: string
  employee_employment_episodes: RawEpisode | null
}

export async function loadBackfillWorklist(admin: SupabaseClient): Promise<BackfillWorklist> {
  const today = getRequestTodayPHT()

  const [markers, dated, undatedExits, datedExits, skipRows] = await Promise.all([
    fetchAllRows<RawEpisode>(() => (admin as any)
      .from('employee_employment_episodes')
      .select(EPISODE_SELECT)
      .eq('source', 'legacy_array')
      .is('start_date', null)
      .order('id')),
    fetchAllRows<RawEpisode>(() => (admin as any)
      .from('employee_employment_episodes')
      .select(EPISODE_SELECT)
      .eq('source', 'backfill_201')
      .order('id')),
    // Undated exits, pending + skipped: a terminal episode is still "pending"
    // while its start_date is null, so one query covers both tabs (the skip
    // ledger below decides which). Unbounded by date on purpose — the whole
    // cohort is ~75 rows and every one of them is worth recovering, not just
    // the ones inside the chart's trailing-12-month window. DATABLE (not
    // TERMINAL) reasons only: back-outs have no start date to find.
    fetchAllRows<RawEpisode>(() => (admin as any)
      .from('employee_employment_episodes')
      .select(EPISODE_SELECT)
      .in('exit_reason', DATABLE_EXIT_REASONS as string[])
      .is('start_date', null)
      .order('id')),
    // Paged: the ledger only grows (one row per exit HR dates), and a plain
    // select would silently stop at PostgREST's 1000-row cap. `episode_id` is
    // the PK, so it is a valid unique tiebreak for the paged reads.
    fetchAllRows<DatedExitLedgerRow>(() => (admin as any)
      .from('exit_start_backfills')
      .select(DATED_EXIT_SELECT), 1000, { tiebreak: ['episode_id'] }),
    // One skip ledger serves BOTH kinds — its PK is episode_id, so an undated
    // exit and a prior-stint marker never collide. (The table name predates the
    // second kind; it is deliberately reused rather than duplicated.) Paged like
    // the dated ledger, and a failed read THROWS with the others: swallowing it
    // moved every skipped record back to Pending (#3185).
    fetchAllRows<{ episode_id: string; note: string | null; skipped_at: string }>(() => (admin as any)
      .from('prior_stint_backfill_skips')
      .select('episode_id, note, skipped_at'), 1000, { tiebreak: ['episode_id'] }),
  ])

  const skips = new Map(skipRows.map(s => [s.episode_id, s]))

  const toRow = (r: RawEpisode, kind: BackfillKind, tab: BackfillRow['tab']): BackfillRow => {
    const isExit = kind === 'undated_exit'
    const placeholderExit = isExit && isUndatedExit(r)
    return {
      kind,
      episodeId: r.id,
      employeeId: r.employee_id,
      name: r.employees?.full_name ?? '(no name)',
      currentCode: r.employees?.guard_code ?? null,
      priorCode: r.guard_code,
      currentStintStart: r.employees?.start_date ?? null,
      detachment: r.employees?.detachments?.name ?? null,
      status: r.employees?.status ?? '—',
      tab,
      start: r.start_date,
      end: r.end_date,
      // A placeholder exit date is not a real end, so the span start->end is not
      // a real duration — leave it unknown rather than feeding a fabricated
      // number into the row badge and the "Years recovered" stat.
      years: r.start_date && r.end_date && !placeholderExit ? stintYears(r.start_date, r.end_date) : null,
      skipNote: skips.get(r.id)?.note ?? null,
      skippedAt: skips.get(r.id)?.skipped_at ?? null,
      exitDate: isExit ? r.end_date : null,
      exitReason: isExit ? r.exit_reason : null,
      exitDateIsPlaceholder: placeholderExit,
    }
  }

  const rows: BackfillRow[] = []
  for (const r of markers) {
    // Prior-stint population = ACTIVE guards only (the spec's 198/229 cohort).
    if (r.employees?.employee_type !== 'guard') continue
    if (!r.employees.status || isPermanentOutStatus(r.employees.status)) continue
    rows.push(toRow(r, 'prior_stint', skips.has(r.id) ? 'skipped' : 'pending'))
  }
  // Dated tab shows every backfill_201 row (even if the guard has since
  // exited — the recovered tenure remains real history).
  for (const r of dated) rows.push(toRow(r, 'prior_stint', 'dated'))

  // Undated exits: NO active-workforce filter — by definition every one of
  // these guards has left, so filtering them out (as the prior-stint half
  // does) would empty the list.
  for (const r of undatedExits) {
    if (r.employees?.employee_type !== 'guard') continue
    rows.push(toRow(r, 'undated_exit', skips.has(r.id) ? 'skipped' : 'pending'))
  }
  for (const led of datedExits) {
    const ep = led.employee_employment_episodes
    if (!ep) continue
    // A ledger row only ever describes a DATABLE terminal episode
    // (dateUndatedExitStart refuses anything else, back-outs included).
    // Re-assert it here so an episode that has since been reopened can't be
    // offered an Undo that would blank the start date of a live stint — which
    // would leave employees.start_date diverged — and so an episode since
    // reclassified as a back-out drops off the worklist entirely.
    if (!ep.exit_reason || !(DATABLE_EXIT_REASONS as string[]).includes(ep.exit_reason)) continue
    // A ledger row whose episode is undated again (an Undo whose ledger delete
    // failed, or a manual correction) would ALSO come back from the pending
    // query above — rendering the same episodeId twice, duplicating a React key
    // and double-counting the tab. The episode's own state wins.
    if (ep.start_date === null) continue
    rows.push(toRow(ep, 'undated_exit', 'dated'))
  }

  // Prior stints read as a name-ordered roster sweep; exits read as a
  // reverse-chronological queue (the recent ones are what still distort the
  // exit-timing median). One comparator rather than two stable passes — a
  // comparator that returns 0 for cross-kind pairs isn't a total order and
  // leaves the result engine-defined.
  rows.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'prior_stint' ? -1 : 1
    if (a.kind === 'undated_exit') {
      const byExit = (b.exitDate ?? '').localeCompare(a.exitDate ?? '')
      if (byExit !== 0) return byExit
    }
    return a.name.localeCompare(b.name)
  })

  const countsFor = (kind: BackfillKind): KindCounts => {
    const mine = rows.filter(r => r.kind === kind)
    const datedRows = mine.filter(r => r.tab === 'dated')
    return {
      pending: mine.filter(r => r.tab === 'pending').length,
      dated: datedRows.length,
      skipped: mine.filter(r => r.tab === 'skipped').length,
      recoveredYears: datedRows.reduce((s, r) => s + (r.years ?? 0), 0),
    }
  }

  return {
    today,
    rows,
    priorStint: countsFor('prior_stint'),
    undatedExit: countsFor('undated_exit'),
  }
}
