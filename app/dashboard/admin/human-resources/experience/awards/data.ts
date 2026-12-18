// app/dashboard/admin/human-resources/experience/awards/data.ts
//
// Loyalty-Awards worklist data loader. Milestone anniversaries (1/5/10 yrs)
// for the trailing 12 months are COMPUTED from experience facts
// (milestonesForMonth); lifecycle state (pending -> prepared -> awarded,
// plus skipped) is STORED in experience_milestone_awards (row present once
// ACTIONED, unique on (employee_id, milestone_years, anniversary_date)).
//
// Note: lib/experience/load.ts's guardMeta map only labels CURRENT-month
// milestone candidates (it narrows the id set to keep the guard-name fetch
// small) — the Awards worklist spans 12 months of candidates, so this loader
// re-fetches names itself rather than relying on guardMeta. This loader uses
// `{ factsOnly: true }` so the loader skips both the 12-month episode
// queries and the guardMeta fetch entirely — this loader never reads either.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { loadExperienceData } from '@/lib/experience/load'
import { trailing12Months } from '@/lib/experience/flow'
import { milestonesForMonth } from '@/lib/experience/selectors'
import { milestoneAwardKey, TERMINAL_EXIT_REASONS } from '@/lib/experience/constants'
import { exitedContextLookup, reconstructExitedMilestones, type TerminalEpisode } from '@/lib/experience/exited-milestones'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import type { AwardTransition, MilestoneAwardRow, MilestoneAwardStatus } from '@/lib/experience/types'

type AwardRow = {
  id: string
  employee_id: string
  milestone_years: number
  anniversary_date: string
  status: MilestoneAwardStatus
  prepared_at: string | null
  prepared_by: string | null
  prepared_note: string | null
  awarded_at: string | null
  awarded_by: string | null
  awarded_note: string | null
  skipped_at: string | null
  skipped_by: string | null
  skipped_note: string | null
}

export type AwardsWorklist = {
  today: string
  months: string[] // oldest→newest, 12 entries
  rows: MilestoneAwardRow[]
}

export async function loadAwardsWorklist(admin: SupabaseClient): Promise<AwardsWorklist> {
  const data = await loadExperienceData(admin, { factsOnly: true })
  const months = trailing12Months(data.today)
  const activeFacts = data.facts.filter(f => !isPermanentOutStatus(f.st))
  const det = (id: string | null) => (id ? data.detNames.get(id) ?? 'Unknown' : 'Unassigned')

  // Compute per-month milestone rows with placeholder names; resolve names after.
  const bare = months.flatMap(monthKey =>
    milestonesForMonth(activeFacts, monthKey, () => '', () => null, det)
      .map(r => ({ ...r, monthKey })),
  )
  const computedKeys = new Set(bare.map(r => milestoneAwardKey(r.id, r.milestoneYears, r.anniversaryDate)))

  // Award DB rows — paginated past PostgREST's 1000-row cap (a plain select
  // would silently truncate; truncated rows would re-render as "Pending" and
  // Prepare on them would be a silent no-op). Run in parallel with the
  // terminal-episodes read below — neither depends on the other.
  const [awards, terminalEpisodes] = await Promise.all([
    fetchAllRows<AwardRow>(() =>
      (admin as any)
        .from('experience_milestone_awards')
        .select(
          'id, employee_id, milestone_years, anniversary_date, status, ' +
          'prepared_at, prepared_by, prepared_note, ' +
          'awarded_at, awarded_by, awarded_note, ' +
          'skipped_at, skipped_by, skipped_note',
        )
        .gte('anniversary_date', `${months[0]}-01`),
    ),
    // Terminal episodes closing within the trailing-12-month window — the
    // source for reconstructing a PENDING milestone for a guard who has
    // since exited (see reconstructExitedMilestones below). Paginated for
    // the same 1000-row-cap reason as the awards read above.
    fetchAllRows<TerminalEpisode>(() =>
      admin
        .from('employee_employment_episodes')
        .select('employee_id, start_date, end_date, exit_reason, detachment_id')
        .in('exit_reason', TERMINAL_EXIT_REASONS as string[])
        .gte('end_date', `${months[0]}-01`),
    ),
  ])

  // Worklist rows are computed from CURRENT facts (`os`, the open-stint
  // start). Once a guard exits, their episode closes (`os` -> null), the
  // computed row disappears, and an already-actioned DB row would become
  // invisible everywhere (every tab + the CSV) — losing history. Reconstruct
  // a synthetic row for every award DB row with no matching computed row.
  const orphanAwards = awards.filter(
    a => !computedKeys.has(milestoneAwardKey(a.employee_id, a.milestone_years, a.anniversary_date)),
  )

  // The gap synthetic rows can't close: a PENDING milestone (no DB row at
  // all) for a guard who has since exited can't be derived from `os` — there
  // is no open stint left. Reconstruct it instead from the guard's closed
  // terminal episode (start_date = stint start, end_date = exit), keeping
  // only milestones actually reached before the exit. Dedupe precedence is
  // computedRows > syntheticRows > reconstructed: drop any reconstructed row
  // whose key already has a DB award row (of either kind above) — that
  // award row already renders it, with its real (possibly non-pending)
  // status.
  const awardKeys = new Set(
    awards.map(a => milestoneAwardKey(a.employee_id, a.milestone_years, a.anniversary_date)),
  )
  const reconstructed = reconstructExitedMilestones(terminalEpisodes, months).filter(
    r => !computedKeys.has(milestoneAwardKey(r.employeeId, r.milestoneYears, r.anniversaryDate))
      && !awardKeys.has(milestoneAwardKey(r.employeeId, r.milestoneYears, r.anniversaryDate)),
  )

  // Resolve names/codes/detachment for every worklist guard (repo rule:
  // chunk per IN). This must run AFTER the awards read above so orphaned
  // (exited) guards' ids can be folded into the id set — that's why the
  // awards read isn't parallelized with the name/profile fetches below.
  const idSet = new Set(bare.map(r => r.id))
  for (const a of orphanAwards) idSet.add(a.employee_id)
  for (const r of reconstructed) idSet.add(r.employeeId)
  const ids = [...idSet]

  const byIds = [...new Set(
    awards.flatMap(a => [a.prepared_by, a.awarded_by, a.skipped_by]).filter((v): v is string => v != null),
  )]

  // selectAllInChunks throws on a failed read: a swallowed chunk would print its guards as "Unknown" and drop the
  // "by" name on a stamp. The page catches the FetchAllRowsError and shows its "couldn't load" alert.
  const [nameRows, profRows] = await Promise.all([
    selectAllInChunks<{ id: string; full_name: string; guard_code: string | null; detachment_id: string | null }>(
      ids,
      chunk => admin.from('employees').select('id, full_name, guard_code, detachment_id').in('id', chunk),
    ),
    selectAllInChunks<{ id: string; full_name: string | null }>(
      byIds,
      chunk => admin.from('profiles').select('id, full_name').in('id', chunk),
    ),
  ])

  const meta = new Map<string, { name: string; code: string | null; detachmentId: string | null }>()
  for (const r of nameRows) meta.set(r.id, { name: r.full_name, code: r.guard_code, detachmentId: r.detachment_id })

  const awardByKey = new Map(awards.map(a => [milestoneAwardKey(a.employee_id, a.milestone_years, a.anniversary_date), a]))

  // Resolve actor display names across all three *_by columns (small set).
  const byName = new Map<string, string>()
  for (const p of profRows) if (p.full_name) byName.set(p.id, p.full_name)

  const transition = (at: string | null, by: string | null, note: string | null): AwardTransition | null =>
    at == null ? null : { at, by: by ? byName.get(by) ?? null : null, note }

  const computedRows: MilestoneAwardRow[] = bare.map(r => {
    const m = meta.get(r.id)
    const a = awardByKey.get(milestoneAwardKey(r.id, r.milestoneYears, r.anniversaryDate)) ?? null
    return {
      ...r,
      name: m?.name ?? 'Unknown',
      code: m?.code ?? null,
      status: a?.status ?? 'pending',
      awardId: a?.id ?? null,
      prepared: a ? transition(a.prepared_at, a.prepared_by, a.prepared_note) : null,
      awarded: a ? transition(a.awarded_at, a.awarded_by, a.awarded_note) : null,
      skipped: a ? transition(a.skipped_at, a.skipped_by, a.skipped_note) : null,
    }
  })

  // Synthetic rows for guards who exited after their milestone was actioned
  // — same MilestoneAwardRow shape, sourced directly from the DB award row
  // rather than a computed fact.
  //
  // These carry the same `exited` marking the reconstructed rows below do:
  // actioning a reconstructed row (Skip / Prepare) creates its DB award row,
  // which moves it out of the reconstructed set and into THIS one. Without the
  // lookup the Exited chip would vanish the moment you acted on the row — so a
  // bulk sweep could never be verified afterwards on the Skipped tab, and the
  // "Exited only" filter would report zero there.
  const exitedContext = exitedContextLookup(terminalEpisodes)
  const syntheticRows: MilestoneAwardRow[] = orphanAwards.map(a => {
    const m = meta.get(a.employee_id)
    return {
      id: a.employee_id,
      name: m?.name ?? 'Unknown',
      code: m?.code ?? null,
      detachment: det(m?.detachmentId ?? null),
      milestoneYears: a.milestone_years,
      anniversaryDate: a.anniversary_date,
      monthKey: a.anniversary_date.slice(0, 7),
      status: a.status,
      awardId: a.id,
      prepared: transition(a.prepared_at, a.prepared_by, a.prepared_note),
      awarded: transition(a.awarded_at, a.awarded_by, a.awarded_note),
      skipped: transition(a.skipped_at, a.skipped_by, a.skipped_note),
      exited: exitedContext(a.employee_id, a.anniversary_date),
    }
  })

  // Reconstructed rows for the previously-unclosable gap: a PENDING milestone
  // for a guard with no DB award row who has since exited. Always pending
  // (no lifecycle has happened yet) — detachment resolves from the EPISODE's
  // detachment_id (where the guard actually served that stint), not their
  // current employee record.
  const reconstructedRows: MilestoneAwardRow[] = reconstructed.map(r => {
    const m = meta.get(r.employeeId)
    return {
      id: r.employeeId,
      name: m?.name ?? 'Unknown',
      code: m?.code ?? null,
      detachment: det(r.detachmentId),
      milestoneYears: r.milestoneYears,
      anniversaryDate: r.anniversaryDate,
      monthKey: r.monthKey,
      status: 'pending',
      awardId: null,
      prepared: null,
      awarded: null,
      skipped: null,
      exited: { date: r.exitedAt, reason: r.exitReason },
    }
  })

  return { today: data.today, months, rows: [...computedRows, ...syntheticRows, ...reconstructedRows] }
}
