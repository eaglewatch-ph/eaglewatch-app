// The reader behind the 7th-Day Duty monthly summary. Server-only, NOT 'use server': the page gates the viewer first. It reads the table with the
// VIEWER's session client, so the RLS of seven_day_duties decides what each viewer counts (as with seven_day_page, which is SECURITY INVOKER).
// Every read is all or nothing: a failed one is `{ error }`, never a smaller count or a zero.
import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks, selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { loadFailedText } from '@/lib/ui/failure-text'
import { monthBoundsPHT } from '@/lib/datetime/pht'
import { SA_POSITION } from '@/lib/deviations/sa-label'
import { guardLabel } from '@/components/seven-day/helpers'
import { buildSummaryCases, type SummaryCase, type SummaryDuty, type SummaryRef } from './summary'
import type { ReasonPreset } from './presets'
import type { SevenDayClientKind, SevenDayLoadResult, SevenDayStatus } from './types'

// The reason comes through the day's CURRENT submission; the hint names the column, so no other path between the two tables is picked.
const DUTY_COLUMNS =
  'id, guard_id, work_date, detachment_id, streak_start, status, current_submission_id, employees!guard_id(full_name, last_name, first_name, guard_code), seven_day_submissions!current_submission_id(reason_preset)'

type DutyRow = {
  id: string
  guard_id: string
  work_date: string
  detachment_id: string
  streak_start: string
  status: SevenDayStatus
  current_submission_id: string | null
  employees: { full_name: string | null; last_name: string | null; first_name: string | null; guard_code: string | null } | null
  seven_day_submissions: { reason_preset: ReasonPreset } | null
}
type SaRow = { detachment_id: string; employee_id: string; employees: { full_name: string | null } | null }

/** The cases of one client's 7th-day duty days in one month ("YYYY-MM"), void days left out. */
export async function loadSevenDaySummary(clientKind: SevenDayClientKind, month: string): Promise<SevenDayLoadResult<SummaryCase[]>> {
  try {
    const supabase = await createClient()
    // The seven_day_* tables are not in the generated Database type yet.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = supabase as any
    const { from, to } = monthBoundsPHT(month)
    const rows = await fetchAllRows<DutyRow>(() =>
      db.from('seven_day_duties').select(DUTY_COLUMNS).eq('client_kind', clientKind).neq('status', 'void').gte('work_date', from).lt('work_date', to).order('work_date'),
    )
    // A day that has a justification but no readable reason would be counted as "No reason yet": refuse the whole read instead.
    if (rows.some((r) => r.current_submission_id && !r.seven_day_submissions)) throw new Error('A 7th-day justification could not be read')

    const siteIds = [...new Set(rows.map((r) => r.detachment_id))]
    const [sites, supervisors] = await Promise.all([
      selectInChunksStrict<{ id: string; name: string }>(siteIds, (c) => db.from('detachments').select('id, name').in('id', c)),
      selectAllInChunks<SaRow>(siteIds, (c) =>
        db.from('detachment_supervisors').select('id, detachment_id, employee_id, employees!employee_id(full_name)').eq('position', SA_POSITION).in('detachment_id', c),
      ),
    ])
    const siteName = new Map(sites.map((s) => [s.id, s.name]))
    const sasBySite = new Map<string, SummaryRef[]>()
    for (const s of supervisors) {
      const list = sasBySite.get(s.detachment_id) ?? []
      list.push({ id: s.employee_id, name: s.employees?.full_name || 'Name not available' })
      sasBySite.set(s.detachment_id, list)
    }

    const duties: SummaryDuty[] = rows.map((r) => ({
      id: r.id,
      guardId: r.guard_id,
      guardName: guardLabel({ guard_full_name: r.employees?.full_name ?? null, guard_last_name: r.employees?.last_name, guard_first_name: r.employees?.first_name }),
      guardCode: r.employees?.guard_code ?? null,
      workDate: r.work_date,
      streakStart: r.streak_start,
      status: r.status,
      submissionId: r.current_submission_id,
      reason: r.seven_day_submissions?.reason_preset ?? null,
      siteId: r.detachment_id,
      // No FK on the day's site: a merged-away site can leave no row.
      siteName: siteName.get(r.detachment_id) ?? '(removed site)',
    }))
    return { ok: true, data: buildSummaryCases(duties, sasBySite) }
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    return { error: loadFailedText('the 7th-day duty summary') }
  }
}
