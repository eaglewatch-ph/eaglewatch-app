// lib/experience/employment-history-load.ts
// Guard-scoped employment-history loader. The employeeId MUST be server-
// resolved (findEmployeeIdForUser / admin ?as= preview / a page's own
// validated param) — never client-supplied.
//
// The employees lookups run on the caller's session client. The episodes read
// uses the service role (the read rules of that table name the admin tier),
// keyed by the given id and the other records of the same person. The caller's
// own gate is the ONLY gate on that read: pass an id the caller has already
// been checked for.
//
// Deliberately NOT lib/episodes/load.ts — that loader is gated to HR-section
// viewers and returns [] for guards. This one selects only the columns the
// guard surfaces render (never notes, never created_by).
import 'server-only'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { createAdminClient } from '@/lib/supabase/admin'
import { readFailed } from '@/lib/sa-payroll/read-failed'
import { buildEmploymentHistory, type EmploymentHistory } from './employment-history'
import { EmploymentHistoryReadError } from './employment-history-read-error'

type EpisodeRow = {
  guard_code: string | null
  start_date: string | null
  end_date: string | null
  exit_reason: string | null
  source: string
}

export async function loadEmploymentHistory(
  supabase: unknown,
  employeeId: string,
): Promise<EmploymentHistory> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any

  // Sibling employees rows for the same person (typo-pair case) — same
  // person_group merge the HR timeline does (lib/episodes/load.ts).
  // A read error throws EmploymentHistoryReadError: an empty history would read as "no prior service".
  const empRes = await sb
    .from('employees')
    .select('person_group_id')
    .eq('id', employeeId)
    .maybeSingle()
  if (readFailed(empRes)) {
    console.error('[employment-history] person-group read error', empRes?.error)
    throw new EmploymentHistoryReadError('employees')
  }
  // No visible employees row: stop before the service-role read.
  if (!empRes?.data) return buildEmploymentHistory([], getRequestTodayPHT())
  const pgid: string | null = empRes.data.person_group_id ?? null

  let siblingIds = [employeeId]
  if (pgid) {
    const siblingsRes = await sb
      .from('employees')
      .select('id')
      .eq('person_group_id', pgid)
    if (readFailed(siblingsRes)) {
      console.error('[employment-history] sibling employees read error', siblingsRes?.error)
      throw new EmploymentHistoryReadError('employees')
    }
    // A grouped person is read by exactly the ids this lookup returned; none means nothing to read.
    siblingIds = ((siblingsRes?.data ?? []) as { id: string }[]).map(r => r.id)
    if (siblingIds.length === 0) return buildEmploymentHistory([], getRequestTodayPHT())
  }

  const episodesRes = await createAdminClient()
    .from('employee_employment_episodes')
    .select('guard_code, start_date, end_date, exit_reason, source')
    .in('employee_id', siblingIds)   // 1–3 ids, never a wide filter
  if (readFailed(episodesRes)) {
    console.error('[employment-history] episodes read error', episodesRes?.error)
    throw new EmploymentHistoryReadError('employee_employment_episodes')
  }
  const episodes = episodesRes?.data

  return buildEmploymentHistory(
    ((episodes ?? []) as EpisodeRow[]).map(r => ({
      guardCode: r.guard_code,
      startDate: r.start_date,
      endDate: r.end_date,
      exitReason: r.exit_reason,
      source: r.source,
    })),
    getRequestTodayPHT(),
  )
}
