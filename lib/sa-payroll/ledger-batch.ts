// lib/sa-payroll/ledger-batch.ts
// Batch variant of the SA payroll ledger loader: ONE set of ~8 parallel
// queries fetches a whole period's raw rows for ALL requested SAs
// (.in('sa_id', …)), then the pure engine runs per SA. The stats dashboard
// (roll-up + trends) uses this — per-SA loadSaPayrollLedger would cost
// saCount × periods × 9 queries. The digest's SA list grows with the
// permanent-out record, so every .in() list goes through selectInChunks
// (50 ids per request — see the URL-truncation rule in CLAUDE.md), and each
// chunk pages via fetchAllRows past PostgREST's 1000-row per-request cap.

import type { SupabaseClient } from '@supabase/supabase-js'
import { selectAllInChunks, selectInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { buildDutyLedger, type LedgerInput, type LedgerSettings, type LedgerSummary } from './duty-ledger'
import { LedgerUnavailableError } from './ledger-errors'
import { fingerprintLedger, LEDGER_FINGERPRINT_VERSION } from './ledger-fingerprint'
import { saFetchBounds, soundoffWindowQuery, spWindowOr, withDetWindow } from './fetch-window'
import { LEDGER_SELECTS, withKey } from './ledger-selects'
import {
  normalizeSoundoffRows,
  normalizeActivityRows,
  normalizeCoverupRows,
} from './ledger-loader'
import { splitOnDutyNow } from './on-duty-now'
import { getSaPayrollLedgerSettings } from './settings'

/* eslint-disable @typescript-eslint/no-explicit-any */

export type SaBatchRows = {
  soundoffs: any[]   // sa_soundoffs rows carrying sa_id
  sp: any[]          // merged McDo + PS SP inspections carrying sa_id
  det: any[]          // merged McDo + PS DET inspections carrying sa_id
  other: any[]        // sa_other_activities carrying sa_id
  incidents: any[]    // sa_critical_incidents carrying sa_id
  coverups: any[]     // dtr_entries carrying guard_id (same id space as sa_id)
  /** NON-strict fetch only: SAs in a chunk whose read failed (their rows are missing, not absent). */
  incompleteSaIds?: string[]
}

export function partitionBySa<T extends Record<string, any>>(rows: T[], key: string): Map<string, T[]> {
  const map = new Map<string, T[]>()
  for (const r of rows) {
    const id = r[key]
    if (!id) continue
    const list = map.get(id)
    if (list) list.push(r)
    else map.set(id, [r])
  }
  return map
}

/** Pure assembly: partition batch rows per SA and run the engine per SA. */
export function buildLedgersFromBatchRows(args: {
  saIds: string[]
  periodStart: string
  periodEnd: string
  rows: SaBatchRows
  settings: LedgerSettings
}): Map<string, LedgerSummary> {
  const { saIds, periodStart, periodEnd, rows, settings } = args
  const soundoffsBySa = partitionBySa(rows.soundoffs, 'sa_id')
  const spBySa = partitionBySa(rows.sp, 'sa_id')
  const detBySa = partitionBySa(rows.det, 'sa_id')
  const otherBySa = partitionBySa(rows.other, 'sa_id')
  const incidentsBySa = partitionBySa(rows.incidents, 'sa_id')
  const coverupsBySa = partitionBySa(rows.coverups, 'guard_id')

  const out = new Map<string, LedgerSummary>()
  for (const saId of saIds) {
    out.set(saId, buildDutyLedger({
      periodStart,
      periodEnd,
      soundoffs: normalizeSoundoffRows(soundoffsBySa.get(saId) ?? []),
      activities: normalizeActivityRows({
        sp: spBySa.get(saId) ?? [],
        det: detBySa.get(saId) ?? [],
        other: otherBySa.get(saId) ?? [],
        incidents: incidentsBySa.get(saId) ?? [],
      }),
      coverups: normalizeCoverupRows(coverupsBySa.get(saId) ?? []),
      settings,
    }))
  }
  return out
}

/**
 * Fetch the raw rows for a window, for every requested SA. Extracted so the
 * single-period loader and the multi-period one below share ONE definition of
 * what the ledger reads — a second copy would drift and the two surfaces would
 * quietly disagree on totals.
 */
export async function fetchSaBatchRows(
  supabase: SupabaseClient,
  params: { saIds: string[]; periodStart: string; periodEnd: string },
  opts: { strict?: boolean } = {},
): Promise<SaBatchRows> {
  const { saIds, periodStart, periodEnd } = params

  // ± 1-day fetch window — ONE definition, shared with sliceBatchRowsToPairWindow
  // below, loadLedgerInput and the open-duty scan: see fetch-window.ts for why the
  // deprecated naive-Z shape (CLAUDE.md #5) is safe here and deliberately not "tidied".
  const b = saFetchBounds(periodStart, periodEnd)
  const { fetchStartDate, fetchEndDate, startIso, endIso } = b

  const spSelect = withKey('sa_id', LEDGER_SELECTS.sp)
  const detSelect = withKey('sa_id', LEDGER_SELECTS.det)

  // Runs one query shape over saIds in ≤50-id chunks, paging each chunk past
  // the 1000-row cap. `run` must build a FRESH query per call (the pager
  // re-invokes it per page). Non-strict keeps the swallow semantics (log + zero
  // rows) the stats/queue surfaces rely on; strict (approval re-check) THROWS —
  // a missing chunk must never read as "nothing changed".
  const incomplete = new Set<string>()
  const chunked = (label: string, run: (chunk: string[]) => any) =>
    opts.strict
      ? selectAllInChunks<any>(saIds, (chunk) => run(chunk)).catch((e) => {
          throw new LedgerUnavailableError(label, e)
        })
      : selectInChunks(saIds, async (chunk) => {
          try {
            return { data: await fetchAllRows<any>(() => run(chunk).order('id')) }
          } catch (e) {
            console.error('[sa-payroll] batch query failed — its rows are missing from totals', { label, error: e })
            for (const id of chunk) incomplete.add(id)
            return { data: [] }
          }
        })

  // The CI SELECT policy scopes rows to submitted_by/assigned_to/admin/
  // shared_audience — none of which relates to sa_id, an `employees` id in a
  // different id space from those auth.users ids. Reading this one query
  // through the caller's own RLS-scoped `supabase` client would silently
  // drop other SAs' incident cells and minutes out of the duty ledger for
  // any non-admin caller once that policy lands. Read it with the
  // service-role client instead, scoped to a deliberately narrow projection
  // — id, sa_id, incident_date, time_spent_mins, detachment_id, plus the
  // site/client name — with NO incident narrative, ratings, or reporter
  // identity. That's the duty-ledger fact "this SA attended an incident at
  // this site at this time for N minutes," which supervisors already see on
  // this page today. This preserves today's behaviour rather than widening
  // anything; it's required only because the CI policy no longer grants
  // supervisors org-wide read. Every other query in this batch keeps using
  // the passed-in `supabase` client unchanged. Degrades to `supabase` (i.e.
  // today's behaviour) when the service-role key isn't configured, rather
  // than crashing.
  const incidentsClient = hasAdminClient() ? createAdminClient() : supabase

  const [spMcdo, spPs, detMcdo, detPs, other, incidents, soundoffs, coverups] =
    await Promise.all([
      chunked('sp_mcdo', (chunk) => (supabase as any).from('sa_inspections_sp').select(spSelect)
        .in('sa_id', chunk).or(spWindowOr(startIso, endIso, fetchStartDate, fetchEndDate)).is('deleted_at', null)),
      chunked('sp_ps', (chunk) => (supabase as any).from('sa_inspections_planet_sports_sp').select(spSelect)
        .in('sa_id', chunk).or(spWindowOr(startIso, endIso, fetchStartDate, fetchEndDate)).is('deleted_at', null)),
      chunked('det_mcdo', (chunk) => withDetWindow((supabase as any).from('sa_inspections_det').select(detSelect)
        .in('sa_id', chunk), fetchStartDate, fetchEndDate).is('deleted_at', null)),
      chunked('det_ps', (chunk) => withDetWindow((supabase as any).from('sa_inspections_planet_sports_det').select(detSelect)
        .in('sa_id', chunk), fetchStartDate, fetchEndDate).is('deleted_at', null)),
      chunked('other', (chunk) => (supabase as any).from('sa_other_activities')
        .select(withKey('sa_id', LEDGER_SELECTS.other))
        .in('sa_id', chunk).gte('activity_date', fetchStartDate).lte('activity_date', fetchEndDate)),
      chunked('incidents', (chunk) => (incidentsClient as any).from('sa_critical_incidents')
        .select(withKey('sa_id', LEDGER_SELECTS.incidents))
        .in('sa_id', chunk).gte('incident_date', startIso).lt('incident_date', endIso).is('deleted_at', null)),
      chunked('soundoffs', (chunk) => soundoffWindowQuery(supabase, chunk, b)),
      chunked('coverups', (chunk) => (supabase as any).from('dtr_entries')
        .select(withKey('guard_id', LEDGER_SELECTS.coverups))
        .in('guard_id', chunk).gte('work_date', fetchStartDate).lte('work_date', fetchEndDate)),
    ])

  return {
    sp: [...spMcdo, ...spPs],
    det: [...detMcdo, ...detPs],
    other,
    incidents,
    soundoffs,
    coverups,
    incompleteSaIds: [...incomplete],
  }
}

/**
 * One period's display ledgers for the given SAs, plus the SAs whose source read failed (their ledger was built from
 * missing rows, so it understates hours and open duties) and whether the settings read fell back to defaults. A caller
 * that turns the ledgers into a "clear" verdict must treat either as unknown, never as zero.
 */
export async function loadSaPayrollLedgersForPeriodChecked(
  supabase: SupabaseClient,
  params: { saIds: string[]; periodStart: string; periodEnd: string; settings?: LedgerSettings & { settingsFallback?: true }; nowMs?: number },
): Promise<{ ledgers: Map<string, LedgerSummary>; incompleteSaIds: string[]; settingsFallback: boolean }> {
  const { saIds, periodStart, periodEnd } = params
  if (saIds.length === 0) return { ledgers: new Map(), incompleteSaIds: [], settingsFallback: false }

  const [rows, settings] = await Promise.all([
    fetchSaBatchRows(supabase, { saIds, periodStart, periodEnd }),
    params.settings ?? getSaPayrollLedgerSettings(supabase),
  ])

  // A Start the SA is still on shift for is not an open duty (on-duty-now.ts). Display
  // ledgers only — the Submit / approval fingerprints use the strict loaders.
  const nowIso = new Date(params.nowMs ?? Date.now()).toISOString()
  const built = buildLedgersFromBatchRows({ saIds, periodStart, periodEnd, rows, settings })
  return {
    ledgers: new Map([...built].map(([saId, s]) => [saId, splitOnDutyNow(s, nowIso)])),
    incompleteSaIds: rows.incompleteSaIds ?? [],
    settingsFallback: (settings as { settingsFallback?: true }).settingsFallback === true,
  }
}

/**
 * Pure: clip one SA's batch rows to the fetch window `loadSaPayrollLedger`
 * would have used for this period — `[periodStart − 1d, periodEnd + 2d)` on the
 * timestamp columns, `[periodStart − 1d, periodEnd + 1d]` on the date columns.
 *
 * WHY: totals really are window-insensitive (the engine clips every output to
 * `inPeriod`), but `openDuties` is NOT — sound-off pairing is a stateful
 * sequential scan that runs BEFORE the in-period filter, so feeding it a wider
 * stream can pair (or orphan) boundary sound-offs differently than the
 * per-period loader the Submit gate uses. On production data that showed up as
 * a draft with a clean badge that the SA's Submit button still refused.
 * Clipping each pair to the gate's own window makes the two agree by
 * construction.
 */
export function sliceBatchRowsToPairWindow(
  rows: SaBatchRows,
  pair: { periodStart: string; periodEnd: string },
): SaBatchRows {
  const b = saFetchBounds(pair.periodStart, pair.periodEnd)
  // Epoch comparison, not string comparison: PostgREST returns `+00:00`-suffixed
  // timestamps and the bounds are `Z`-suffixed, which sort differently at an
  // exact boundary.
  const ts = (v: string | null | undefined) => {
    if (!v) return false
    const t = Date.parse(v)
    return t >= b.startMs && t < b.endMs
  }
  const day = (v: string | null | undefined) => !!v && v >= b.fetchStartDate && v <= b.fetchEndDate
  return {
    soundoffs: rows.soundoffs.filter((r) => ts(r.submitted_at)),
    // Mirrors the SP read's .or(): dated rows by visit_date (like `other`), legacy rows by submitted_at.
    sp: rows.sp.filter((r) => (r.visit_date != null ? day(r.visit_date) : ts(r.submitted_at))),
    det: rows.det.filter((r) => day(r.visit_date)),
    other: rows.other.filter((r) => day(r.activity_date)),
    incidents: rows.incidents.filter((r) => ts(r.incident_date)),
    coverups: rows.coverups.filter((r) => day(r.work_date)),
  }
}

/** This SA's rows (already partitioned) → the exact LedgerInput the per-period
 *  loader would build for `pair`: clipped to the pair's own fetch window first
 *  (pairing is window-sensitive — see sliceBatchRowsToPairWindow), then
 *  normalized by the SAME functions ledger-loader uses. Shared by the advisory
 *  and the strict pair loaders so they can never disagree. */
export function ledgerInputForPair(rows: SaBatchRows, pair: SaLedgerPair, settings: LedgerSettings): LedgerInput {
  const clipped = sliceBatchRowsToPairWindow(rows, pair)
  return {
    periodStart: pair.periodStart,
    periodEnd: pair.periodEnd,
    soundoffs: normalizeSoundoffRows(clipped.soundoffs),
    activities: normalizeActivityRows(clipped),
    coverups: normalizeCoverupRows(clipped.coverups),
    settings,
  }
}

function rowsForSa(rows: SaBatchRows) {
  const soundoffs = partitionBySa(rows.soundoffs, 'sa_id')
  const sp = partitionBySa(rows.sp, 'sa_id')
  const det = partitionBySa(rows.det, 'sa_id')
  const other = partitionBySa(rows.other, 'sa_id')
  const incidents = partitionBySa(rows.incidents, 'sa_id')
  const coverups = partitionBySa(rows.coverups, 'guard_id')
  return (saId: string): SaBatchRows => ({
    soundoffs: soundoffs.get(saId) ?? [],
    sp: sp.get(saId) ?? [],
    det: det.get(saId) ?? [],
    other: other.get(saId) ?? [],
    incidents: incidents.get(saId) ?? [],
    coverups: coverups.get(saId) ?? [],
  })
}

/** One (SA, period) cell to compute. */
export type SaLedgerPair = { saId: string; periodStart: string; periodEnd: string }

/** Map key for a pair's ledger — `${saId}|${periodStart}`. */
export function saLedgerPairKey(pair: SaLedgerPair): string {
  return `${pair.saId}|${pair.periodStart}`
}

/**
 * Ledgers for an arbitrary set of (SA, period) pairs spanning DIFFERENT periods,
 * in ONE set of queries.
 *
 * The obvious implementation — call loadSaPayrollLedgersForPeriodChecked once per
 * distinct period — costs 8 queries PER PERIOD, which is what made provisional
 * totals unaffordable on a list showing a dozen periods at once. This instead
 * fetches the UNION window once and re-runs the pure engine per pair, with each
 * pair's rows first clipped back to that period's own fetch window
 * (`sliceBatchRowsToPairWindow`). The clip is load-bearing: totals are safe
 * either way (`inPeriod` clips them), but sound-off PAIRING is a stateful scan
 * over whatever stream it is handed, so an unclipped union window can score
 * `openDuties` differently than the per-period loader the Submit gate uses —
 * i.e. show an admin a clean badge on a draft the SA cannot actually submit.
 *
 * Bounded by `maxPairs`: the union window widens with the oldest pair, so an
 * unbounded call could sweep years of sound-offs. Over the cap the OLDEST pairs
 * are dropped (the recent periods are the ones a reviewer is acting on) and the
 * drop is logged + reported in `truncated` — never silently.
 *
 * `incompleteSaIds` lists SAs whose rows could not be fully read (a failed source
 * query is swallowed to zero rows here): their ledgers are NOT trustworthy.
 */
export async function loadSaPayrollLedgersForPairs(
  supabase: SupabaseClient,
  params: { pairs: SaLedgerPair[]; settings?: LedgerSettings; maxPairs?: number; nowMs?: number },
): Promise<{ ledgers: Map<string, LedgerSummary>; truncated: number; incompleteSaIds: string[] }> {
  const maxPairs = params.maxPairs ?? 200
  // Dedupe: the same (sa, period) can appear twice if two DMC rows point at
  // duplicate periods.
  const deduped = [...new Map(params.pairs.map((p) => [saLedgerPairKey(p), p])).values()]
    .sort((a, b) => (a.periodStart < b.periodStart ? 1 : -1))
  const pairs = deduped.slice(0, maxPairs)
  const truncated = deduped.length - pairs.length
  if (truncated > 0) {
    console.warn('[sa-payroll] provisional totals: oldest (SA, period) pairs dropped over the cap', { droppedPairs: truncated, maxPairs })
  }
  if (pairs.length === 0) return { ledgers: new Map(), truncated, incompleteSaIds: [] }

  const saIds = [...new Set(pairs.map((p) => p.saId))]
  const periodStart = pairs.reduce((min, p) => (p.periodStart < min ? p.periodStart : min), pairs[0].periodStart)
  const periodEnd = pairs.reduce((max, p) => (p.periodEnd > max ? p.periodEnd : max), pairs[0].periodEnd)

  const [rows, settings] = await Promise.all([
    fetchSaBatchRows(supabase, { saIds, periodStart, periodEnd }),
    params.settings ?? getSaPayrollLedgerSettings(supabase),
  ])

  const forSa = rowsForSa(rows)
  const nowIso = new Date(params.nowMs ?? Date.now()).toISOString()
  const ledgers = new Map<string, LedgerSummary>()
  for (const pair of pairs) {
    // ledgerInputForPair clips this SA's union-window rows back to the pair's
    // own fetch window so pairing sees exactly the stream the Submit gate's
    // loader would fetch.
    // On-duty-now Start moves out of openDuties (display ledger — see on-duty-now.ts).
    ledgers.set(
      saLedgerPairKey(pair),
      splitOnDutyNow(buildDutyLedger(ledgerInputForPair(forSa(pair.saId), pair, settings)), nowIso),
    )
  }
  // SAs whose source read failed: their ledger above was built from missing rows
  // (0 open duties, understated hours), so a caller that shows it as a figure must
  // skip them. Not applied here — the digest / bulk callers keep their behaviour.
  return { ledgers, truncated, incompleteSaIds: rows.incompleteSaIds ?? [] }
}

export type StrictPairLedger = { summary: LedgerSummary; fingerprint: string; fingerprintVersion: number }

/**
 * Strict ledgers + fingerprints for (SA, period) pairs — the approval re-check
 * and the queue's "Changed after submit" pill. Unlike loadSaPayrollLedgersForPairs
 * there is NO cap (a dropped pair would be an unverified approval) and ANY failed
 * read throws LedgerUnavailableError. Call with the service-role client after the
 * caller's gate. Fingerprints equal loadSaPayrollLedgerStrict's for the same data.
 */
export async function loadStrictLedgersForPairs(
  supabase: SupabaseClient,
  pairs: SaLedgerPair[],
): Promise<Map<string, StrictPairLedger>> {
  const deduped = [...new Map(pairs.map((p) => [saLedgerPairKey(p), p])).values()]
  if (deduped.length === 0) return new Map()
  const saIds = [...new Set(deduped.map((p) => p.saId))]
  const periodStart = deduped.reduce((m, p) => (p.periodStart < m ? p.periodStart : m), deduped[0].periodStart)
  const periodEnd = deduped.reduce((m, p) => (p.periodEnd > m ? p.periodEnd : m), deduped[0].periodEnd)

  const [rows, settings] = await Promise.all([
    fetchSaBatchRows(supabase, { saIds, periodStart, periodEnd }, { strict: true }),
    getSaPayrollLedgerSettings(supabase, { strict: true }),
  ])
  const forSa = rowsForSa(rows)
  const out = new Map<string, StrictPairLedger>()
  for (const pair of deduped) {
    const input = ledgerInputForPair(forSa(pair.saId), pair, settings)
    const summary = buildDutyLedger(input)
    out.set(saLedgerPairKey(pair), {
      summary,
      fingerprint: fingerprintLedger({ periodStart: pair.periodStart, periodEnd: pair.periodEnd, summary }),
      fingerprintVersion: LEDGER_FINGERPRINT_VERSION,
    })
  }
  return out
}
