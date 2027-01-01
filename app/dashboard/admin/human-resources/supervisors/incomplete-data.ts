/* eslint-disable @typescript-eslint/no-explicit-any */
// The reads behind "Incomplete info". The caller has gated the page. Every read is whole and a failed one throws.
import 'server-only'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { phtDateOf } from '@/lib/datetime/pht'
import { hasNoLogin } from '@/lib/employees/no-login'
import { ownTotalActual } from '@/lib/allowance/pool-scope'
import type { LoadedPoolScope } from '@/lib/allowance/pool-scope-loader'
import type { IncompletePerson, IncompleteSite } from './incomplete'

type RosterSite = Pick<IncompleteSite, 'detachmentId' | 'detachmentName' | 'position'> & { employeeId: string }

/**
 * Every supervisor assignment behind the roster (Security Assistants out). It reads the pool scope's rows, which the
 * roster's filters do not narrow. `nameOf` answers undefined for a detachment the roster does not list.
 */
export function incompleteSites(
  supervisorRows: LoadedPoolScope['supervisorRows'],
  nameOf: (detachmentId: string) => string | undefined,
): RosterSite[] {
  return [...supervisorRows].flatMap(([detachmentId, rows]) => {
    const detachmentName = nameOf(detachmentId)
    if (detachmentName === undefined) return []
    return rows
      .filter((s) => s.position && s.position !== 'Security Assistant')
      .map((s) => ({ employeeId: s.employee_id, detachmentId, detachmentName, position: s.position }))
  })
}

/** The people behind those assignments. `detail` adds what only the tab itself shows (position dates, promotion days). */
export async function loadIncompletePeople(
  supabase: any,
  sites: readonly RosterSite[],
  supervisorSince: ReadonlyMap<string, string | null>,
  detail: boolean,
  today: string,
): Promise<IncompletePerson[]> {
  const ids = [...new Set(sites.map((s) => s.employeeId))]
  const [employees, allowances, periods, promotions] = await Promise.all([
    selectAllInChunks<{ id: string; full_name: string | null; guard_code: string | null; user_id: string | null; linked_user_ids: (string | null)[] | null; start_date: string | null }>(
      ids, (chunk) => supabase.from('employees').select('id, full_name, guard_code, user_id, linked_user_ids, start_date').in('id', chunk)),
    // The amounts in force today.
    selectAllInChunks<{ employee_id: string; detachment_id: string; client_subsidized: string | null; agency_subsidized: string | null }>(
      ids, (chunk) => supabase.from('detachment_supervisor_allowance')
        .select('id, employee_id, detachment_id, client_subsidized, agency_subsidized').in('employee_id', chunk)
        .lte('effective_from', today).or(`effective_to.is.null,effective_to.gte.${today}`)),
    detail
      ? fetchAllRows<{ id: number; employee_id: string; detachment_id: string | null; started_on: string | null }>(
          () => supabase.from('supervisor_position_history').select('id, employee_id, detachment_id, started_on').is('ended_on', null))
      : [],
    detail
      ? fetchAllRows<{ employee_id: string; changed_at: string }>(
          () => supabase.from('employee_classification_changes').select('id, employee_id, changed_at').eq('to_type', 'supervisor').eq('direction', 'promote'))
      : [],
  ])
  const onRoster = new Set(sites.map((s) => `${s.employeeId}:${s.detachmentId}`))
  // Recorded = a client or agency amount at any site they are on.
  const recorded = new Set(allowances
    .filter((a) => onRoster.has(`${a.employee_id}:${a.detachment_id}`)
      && ownTotalActual(a) !== null)
    .map((a) => a.employee_id))
  const open = new Map(periods.map((p) => [`${p.employee_id}:${p.detachment_id}`, p]))
  const promotedOn = new Map<string, string>()
  for (const c of promotions) {
    const day = phtDateOf(c.changed_at)
    if (day > (promotedOn.get(c.employee_id) ?? '')) promotedOn.set(c.employee_id, day)
  }
  return employees
    .map((e) => ({
      employeeId: e.id,
      name: e.full_name,
      code: e.guard_code,
      joinedOn: e.start_date,
      supervisorSince: supervisorSince.get(e.id) ?? null,
      noLogin: hasNoLogin(e.user_id, e.linked_user_ids),
      promotedOn: promotedOn.get(e.id) ?? null,
      sites: sites.filter((s) => s.employeeId === e.id).map(({ employeeId: _employeeId, ...site }) => {
        const period = open.get(`${e.id}:${site.detachmentId}`)
        return { ...site, allowanceMissing: !recorded.has(e.id), periodId: period?.id ?? null, positionSince: period?.started_on ?? null }
      }),
    }))
    .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '') || a.employeeId.localeCompare(b.employeeId))
}
