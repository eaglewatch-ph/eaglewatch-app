// The duty-day read shared by the monthly summary and the approvals overview: the columns, the row, the sites and each site's current SAs.
// Server-only. Every read THROWS when it fails, so a caller answers `{ error }`, never a smaller count.
import 'server-only'
import type { createClient } from '@/lib/supabase/server'
import { selectAllInChunks, selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { SA_POSITION } from '@/lib/deviations/sa-label'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { guardLabel } from '@/components/seven-day/helpers'
import { REMOVED_SITE, type SummaryDuty, type SummaryRef } from './summary'
import type { ReasonPreset } from './presets'
import type { SevenDayStatus } from './types'

type Supa = Awaited<ReturnType<typeof createClient>>

// The reason comes through the day's CURRENT submission; the hint names the column, so no other path between the two tables is picked.
export const DUTY_COLUMNS =
  'id, guard_id, work_date, detachment_id, streak_start, status, current_submission_id, employees!guard_id(full_name, last_name, first_name, guard_code), seven_day_submissions!current_submission_id(reason_preset, reliever_asked)'

export type DutyRow = {
  id: string
  guard_id: string
  work_date: string
  detachment_id: string
  streak_start: string
  status: SevenDayStatus
  current_submission_id: string | null
  employees: { full_name: string | null; last_name: string | null; first_name: string | null; guard_code: string | null } | null
  seven_day_submissions: { reason_preset: ReasonPreset; reliever_asked: boolean | null } | null
}
type SaRow = { detachment_id: string; employee_id: string; employees: { full_name: string | null } | null }

/** The current SAs of each site; a site with none has no entry. */
export async function readSasBySite(supabase: Supa, siteIds: string[]): Promise<Map<string, SummaryRef[]>> {
  const supervisors = await selectAllInChunks<SaRow>(siteIds, (c) =>
    supabase.from('detachment_supervisors').select('id, detachment_id, employee_id, employees!employee_id(full_name)').eq('position', SA_POSITION).in('detachment_id', c),
  )
  const sasBySite = new Map<string, SummaryRef[]>()
  for (const s of supervisors) {
    const list = sasBySite.get(s.detachment_id) ?? []
    list.push({ id: s.employee_id, name: s.employees?.full_name || 'Name not available' })
    sasBySite.set(s.detachment_id, list)
  }
  return sasBySite
}

/** `open` = the site can still be deployed to (not terminated). */
export type DutySite = { name: string; open: boolean }

export async function readSites(supabase: Supa, siteIds: string[]): Promise<Map<string, DutySite>> {
  const sites = await selectInChunksStrict<{ id: string; name: string; status: string }>(siteIds, (c) => supabase.from('detachments').select('id, name, status').in('id', c))
  return new Map(sites.map((s) => [s.id, { name: s.name, open: (DETACHMENT_ACTIVE_STATUSES as readonly string[]).includes(s.status) }]))
}

export function toSummaryDuties(rows: readonly DutyRow[], sites: ReadonlyMap<string, DutySite>): SummaryDuty[] {
  // A day that has a justification but no readable reason would be counted as "No reason yet": refuse the whole read instead.
  if (rows.some((r) => r.current_submission_id && !r.seven_day_submissions)) throw new Error('A 7th-day justification could not be read')
  return rows.map((r) => ({
    id: r.id,
    guardId: r.guard_id,
    guardName: guardLabel({ guard_full_name: r.employees?.full_name ?? null, guard_last_name: r.employees?.last_name, guard_first_name: r.employees?.first_name }),
    guardCode: r.employees?.guard_code ?? null,
    workDate: r.work_date,
    streakStart: r.streak_start,
    status: r.status,
    submissionId: r.current_submission_id,
    reason: r.seven_day_submissions?.reason_preset ?? null,
    relieverAsked: r.seven_day_submissions?.reliever_asked ?? null,
    siteId: r.detachment_id,
    // No FK on the day's site: a merged-away site can leave no row.
    siteName: sites.get(r.detachment_id)?.name ?? REMOVED_SITE,
    siteOpen: sites.get(r.detachment_id)?.open ?? false,
  }))
}
