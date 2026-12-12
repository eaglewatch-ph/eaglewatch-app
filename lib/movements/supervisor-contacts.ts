// The supervisor to call about a guard, per detachment, for the Out Guards rows: the Detachment
// Commander when there is one, else the first other assigned supervisor (command order), with their
// mobile number. Contact numbers are service-role only (lib/employees/pii-lookup.ts); the callers
// (tracker/page.tsx) sit behind requireAdminSection('deployment').
//
// Advisory: a failed read must not take the whole worklist down, but it must not read as "No supervisor
// assigned" either. A failed assignment read returns `unavailable: true` (rows say so); a failed phone read keeps the
// names and flags `phoneUnavailable` per contact (same split as the detachment panel's numbersFailed).
// Non-commander numbers are read only for viewers with the human-resources section (contactLookupIds).

import { supervisorContactsFromRows, contactLookupIds, type SupervisorRow } from '@/app/dashboard/admin/clients/detachments/panel-data-helpers'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { isPermanentOutStatus } from '@/lib/employee-statuses'

export type SupervisorContact = { name: string; position: string | null; phone: string | null; phoneUnavailable: boolean }

type Embedded = SupervisorRow & { detachment_id: string }

export async function loadSupervisorContacts(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  detachmentIds: string[],
  canSeeHr: boolean,
): Promise<{ contacts: Map<string, SupervisorContact>; unavailable: boolean }> {
  const out = new Map<string, SupervisorContact>()
  const ids = [...new Set(detachmentIds.filter(Boolean))]
  if (ids.length === 0) return { contacts: out, unavailable: false }
  const picked = new Map<string, { id: string; name: string; position: string | null; commander: boolean }>()
  try {
    const rows = await selectAllInChunks<Embedded>(
      ids,
      (chunk) => supabase
        .from('detachment_supervisors')
        .select('detachment_id, position, shift, employees!employee_id(id, full_name, status)')
        .in('detachment_id', chunk),
      { tiebreak: ['detachment_id', 'employee_id', 'position'] },
    )
    const byDet = new Map<string, Embedded[]>()
    for (const r of rows) {
      const list = byDet.get(r.detachment_id) ?? []
      list.push(r)
      byDet.set(r.detachment_id, list)
    }
    for (const [det, list] of byDet) {
      const { commanders, others } = supervisorContactsFromRows(list, isPermanentOutStatus)
      const dc = commanders[0]
      if (dc) picked.set(det, { id: dc.id, name: dc.name, position: 'Detachment Commander', commander: true })
      else if (others[0]) picked.set(det, { id: others[0].id, name: others[0].name, position: others[0].position && others[0].position !== '—' ? others[0].position : null, commander: false })
    }
  } catch (e) {
    console.error('[tracker] supervisor contacts unavailable', e)
    return { contacts: new Map(), unavailable: true }
  }
  const picks = [...picked.values()]
  const lookup = new Set(contactLookupIds(
    { commanders: picks.filter((p) => p.commander), others: picks.filter((p) => !p.commander) },
    canSeeHr,
  ))
  let phoneFailed = false
  const pii = lookup.size === 0
    ? new Map<string, { contact_number: string | null }>()
    : await loadEmployeePii(
        [...lookup],
        ['contact_number'],
        "requireAdminSection('deployment') in guard-movement/tracker/page.tsx",
      ).catch((e: unknown) => {
        console.error('[tracker] supervisor phone lookup failed', e)
        phoneFailed = true
        return new Map<string, { contact_number: string | null }>()
      })
  for (const [det, p] of picked) {
    out.set(det, {
      name: p.name,
      position: p.position,
      phone: pii.get(p.id)?.contact_number ?? null,
      phoneUnavailable: phoneFailed && lookup.has(p.id),
    })
  }
  return { contacts: out, unavailable: false }
}
