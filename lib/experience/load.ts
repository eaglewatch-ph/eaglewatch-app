// lib/experience/load.ts
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { fetchAllRows, FetchAllRowsError } from '@/lib/dashboard/fetch-all-rows'
import { assertExperienceRead, ExperienceReadError } from './read-error'
import {
  EXIT_BACKFILL_DATE, EXIT_BACKFILL_SOURCE, NOT_UNDATED_EXIT_OR_FILTER, TERMINAL_EXIT_REASONS,
} from './constants'
import type { EpisodeRow, GuardFact } from './types'

export type ExperienceData = {
  today: string
  facts: GuardFact[]
  factsById: Map<string, GuardFact>
  /** Episodes whose start_date is within the trailing 12 months (gained + trend). */
  gainedEpisodes: EpisodeRow[]
  /**
   * Terminal episodes whose end_date is within the trailing 12 months (lost +
   * trend), EXCLUDING bulk-close placeholders — see `undatedExitCount`.
   */
  lostEpisodes: EpisodeRow[]
  /**
   * Exits dropped from `lostEpisodes` because their end_date is the
   * 2026-05-27 placeholder, not a real date — surfaced as a chart caption so
   * the quiet month reads as "unknown", not "nobody left". 0 once the
   * backfill date falls out of the trailing-12-month window (from Jun 2027).
   */
  undatedExitCount: number
  /** id -> detachment name (active + inactive; lost guards may be from terminated sites). */
  detNames: Map<string, string>
  /** id -> detachment status — lets exit-history surfaces mark terminated sites. */
  detStatus: Map<string, string>
  /** guard id -> { name, code } for drill-down/milestone labeling. */
  guardMeta: Map<string, { name: string; code: string | null }>
  detachmentOptions: { id: string; name: string }[]
  /** detachment id -> its client (company). Absent entry => detachment has no client. */
  detToClient: Map<string, { id: string; name: string }>
}

// First day of the oldest of the 12 trailing calendar-month buckets (see
// lib/experience/flow.ts:trailing12Months) — the load window must match the
// bucket set exactly, or episodes in the tail of the oldest month are loaded
// but never bucketed (or vice versa).
function trailing12Start(today: string): string {
  const [y, m] = today.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1 - 11, 1, 12)).toISOString().slice(0, 10)
}

export async function loadExperienceData(
  admin: SupabaseClient,
  opts?: {
    since?: string
    factsOnly?: boolean
    skipGained?: boolean
    skipGuardMeta?: boolean
    /**
     * `'episode-guards'` scopes the facts blob to the guards that appear in the
     * episodes THIS call loaded, instead of every guard in the company:
     * ~2.7 MB → ~310 KB on a trailing-12-month window. Only safe for callers
     * that read `factsById` strictly by an episode's `employee_id` — the
     * detachment-profile exit-timing panel is the case it was built for. A
     * caller that iterates `facts`, or looks up a guard with no in-window
     * episode, must NOT set it (it would silently see fewer guards, not fail).
     * Costs one extra round trip: the id set isn't known until the episode
     * queries return, so the facts RPC can no longer run alongside them.
     */
    factsScope?: 'episode-guards'
  },
): Promise<ExperienceData> {
  const today = getRequestTodayPHT()
  const since = opts?.since ?? trailing12Start(today)
  // Awards-worklist callers (awards/data.ts:loadAwardsWorklist) only ever
  // read `facts` + `detNames` + `today` from this loader's return value, but
  // paid for both 12-month episode queries AND the guardMeta label fetch on
  // every call anyway (then re-fetched names itself for its own wider
  // 12-month guard set). `factsOnly` skips both — episodes come back empty,
  // guardMeta comes back empty — for callers that don't touch them. Default
  // (false/omitted) behavior is unchanged.
  const factsOnly = opts?.factsOnly ?? false
  // Narrower skips for lost-side-only callers (the detachment-profile exit-
  // timing panel): `skipGained` empties gainedEpisodes; `skipGuardMeta`
  // empties the label map (chart surfaces render no per-guard names, and the
  // label fetch is ~1 chunked query per 40 exited guards — the single most
  // expensive part of this loader after the facts RPC). Defaults unchanged.
  const skipGained = factsOnly || (opts?.skipGained ?? false)
  const skipGuardMeta = factsOnly || (opts?.skipGuardMeta ?? false)
  // factsOnly loads NO episodes, so scoping facts to them would return an empty
  // blob — exactly the opposite of what a facts-only caller asked for. The two
  // options are mutually exclusive and factsOnly wins.
  const scopeFactsToEpisodes = !factsOnly && opts?.factsScope === 'episode-guards'

  // Both episode queries are paginated via fetchAllRows to bypass PostgREST's
  // silent 1000-row cap — a plain select would truncate and, worse, would
  // truncate the OLDEST rows first (both queries order newest-first), so an
  // ever-growing window (the recalibration cron loads since 2026-05-01) would
  // silently lose its earliest months while still reporting success.
  // Exits stamped with the bulk-close PLACEHOLDER date (isUndatedExit) are
  // dropped at the query, not in TS: they are the single largest slice of this
  // read (4,467 rows) and no surface downstream may bucket them by month.
  // NOT_UNDATED_EXIT_OR_FILTER keeps a row when EITHER its date isn't the
  // placeholder OR its source isn't the import — i.e. it drops only the
  // date+source pair. Counted separately below so the UI can say how many
  // were withheld.
  const backfillInWindow = EXIT_BACKFILL_DATE >= since

  // A database error on an episode read becomes the one ExperienceReadError callers catch, so a page can
  // show "Couldn't load" instead of the raw error card. Anything else rethrows untouched.
  const episodeRead = <T,>(p: Promise<T>): Promise<T> =>
    p.catch((e: unknown) => {
      if (e instanceof FetchAllRowsError) {
        console.error('[experience] read error', { read: 'employee_employment_episodes', code: e.code })
        throw new ExperienceReadError('employee_employment_episodes')
      }
      throw e
    })

  const [wholeCompanyFactsRes, gainedEpisodes, lostEpisodes, detRes, undatedRes] = await Promise.all([
    // Held back when the caller opted into episode-scoped facts — the id set
    // doesn't exist until the two episode queries below resolve.
    scopeFactsToEpisodes
      ? Promise.resolve(null)
      : (admin as any).rpc('get_guard_experience_facts'),
    skipGained
      ? Promise.resolve([] as EpisodeRow[])
      : episodeRead(fetchAllRows<EpisodeRow>(() =>
          admin
            .from('employee_employment_episodes')
            .select('employee_id, start_date, end_date, exit_reason, detachment_id')
            .gte('start_date', since)
            // Backfilled prior stints (HR dating a legacy_array marker from the
            // 201 file) are paper history entered TODAY about a stint that
            // already ended — never a "gained" event. Before the backfill
            // worklist they were excluded incidentally (NULL start_date); once
            // dated, a short recent prior stint can land its start inside the
            // trailing window and would fabricate a gain in the trend chart,
            // the gained drill-down (earliest in-window start wins the "hire"
            // slot), and the drain-recalibration cron. Tenure still counts
            // them via v_guard_experience_days — this filter only keeps them
            // out of the FLOW pipeline. (source is NOT NULL, so .neq is safe.)
            .neq('source', 'backfill_201')
            .order('start_date', { ascending: false }),
        )),
    factsOnly
      ? Promise.resolve([] as EpisodeRow[])
      : episodeRead(fetchAllRows<EpisodeRow>(() =>
          admin
            .from('employee_employment_episodes')
            // exit_sub_reason: lost-side only — stamped from the terminating
            // movement; the gained query never reads it.
            .select('employee_id, start_date, end_date, exit_reason, detachment_id, exit_sub_reason')
            .in('exit_reason', TERMINAL_EXIT_REASONS as string[])
            .gte('end_date', since)
            .or(NOT_UNDATED_EXIT_OR_FILTER)
            .order('end_date', { ascending: false }),
        )),
    admin.from('detachments').select('id, name, status, client_id, clients(id, name)').order('name'),
    // Head-only count — no rows cross the wire. Skipped entirely once the
    // placeholder date ages out of the window (or for facts-only callers).
    factsOnly || !backfillInWindow
      ? Promise.resolve(null)
      : admin
          .from('employee_employment_episodes')
          .select('employee_id', { count: 'exact', head: true })
          .in('exit_reason', TERMINAL_EXIT_REASONS as string[])
          .eq('end_date', EXIT_BACKFILL_DATE)
          .eq('source', EXIT_BACKFILL_SOURCE),
  ])

  // Scoped mode: one follow-up RPC for just the guards we actually loaded
  // episodes for. `get_guard_experience_facts_for` shares its body with the
  // zero-arg function (migration 20260826120000) — NULL there means "every
  // guard", so the two can't drift. Ids ride in the POST body, not a URL
  // filter, so the ~50-uuid `.in()` ceiling doesn't apply.
  const factsRes = wholeCompanyFactsRes ?? await (admin as any).rpc(
    'get_guard_experience_facts_for',
    {
      p_employee_ids: [...new Set(
        [...gainedEpisodes, ...lostEpisodes].map(e => e.employee_id),
      )],
    },
  )

  // Facts and detachments feed every figure and every name: a read error must not pass as zeros.
  assertExperienceRead(factsRes, 'get_guard_experience_facts')
  assertExperienceRead(detRes, 'detachments')

  const facts = (factsRes.data ?? []) as GuardFact[]
  const factsById = new Map(facts.map(f => [f.id, f]))

  // A failed count must not blank the page — degrade to "no caption" (0) and
  // log, matching how page.tsx handles the snapshot/award-row reads.
  if (undatedRes?.error) console.error('[experience] undated-exit count failed', undatedRes.error)
  const undatedExitCount = undatedRes?.error ? 0 : undatedRes?.count ?? 0

  const detRows = (detRes.data ?? []) as unknown as { id: string; name: string; status: string; client_id: string | null; clients: { id: string; name: string } | null }[]
  const detNames = new Map(detRows.map(d => [d.id, d.name]))
  const detStatus = new Map(detRows.map(d => [d.id, d.status]))
  const detachmentOptions = detRows.map(d => ({ id: d.id, name: d.name }))
  const detToClient = new Map<string, { id: string; name: string }>()
  for (const d of detRows) if (d.clients) detToClient.set(d.id, { id: d.clients.id, name: d.clients.name })

  // Guard labels: only the guards that appear in a drill-down/milestone need names.
  // Fetch by the union of drill-down guard ids + milestone-eligible facts (bounded).
  // Skipped entirely for factsOnly callers (they never read guardMeta).
  const guardMeta = new Map<string, { name: string; code: string | null }>()
  if (!skipGuardMeta) {
    const labelIds = new Set<string>()
    for (const e of gainedEpisodes) labelIds.add(e.employee_id)
    for (const e of lostEpisodes) labelIds.add(e.employee_id)
    // Milestone candidates: narrow to open-stint starts whose anniversary month is
    // THIS month — keeps the id set to the milestone-eligible handful instead of
    // pulling in the whole active workforce.
    for (const f of facts) if (f.os && f.os.slice(5, 7) === today.slice(5, 7)) labelIds.add(f.id)
    const ids = [...labelIds]
    const CHUNK = 40 // never send >~50 ids per PostgREST IN (repo rule)
    const chunks: string[][] = []
    for (let i = 0; i < ids.length; i += CHUNK) chunks.push(ids.slice(i, i + CHUNK))
    const chunkResults = await Promise.all(
      chunks.map(slice =>
        admin.from('employees').select('id, full_name, guard_code').in('id', slice),
      ),
    )
    for (const res of chunkResults) {
      assertExperienceRead(res, 'employees')
      const { data } = res
      for (const r of (data ?? []) as { id: string; full_name: string; guard_code: string | null }[]) {
        guardMeta.set(r.id, { name: r.full_name, code: r.guard_code })
      }
    }
  }

  return { today, facts, factsById, gainedEpisodes, lostEpisodes, undatedExitCount, detNames, detStatus, guardMeta, detachmentOptions, detToClient }
}
