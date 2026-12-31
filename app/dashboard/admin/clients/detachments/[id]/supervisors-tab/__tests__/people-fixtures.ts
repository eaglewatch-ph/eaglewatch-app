// Made-up data for the Supervisors list and its side panel.
import type { ComputedSupervisorRow } from '@/lib/allowance/compute'
import type { SupervisorsTabData, TabPersonDetail } from '../data'

export const computedRow = (over: Partial<ComputedSupervisorRow> = {}): ComputedSupervisorRow => ({
  detachment_id: 'omega', employee_id: 'e1', position: 'Detachment Commander', shift: 'DS', full_name: 'Ana Cruz', guard_code: 'G1',
  client_subsidized: null, agency_subsidized: null, count_override: null, standard_override: null,
  handled: null, standard: null, total_actual: null, excess_lacking: null,
  ...over,
})

export const detail = (over: Partial<TabPersonDetail> = {}): TabPersonDetail => ({
  position_since: '2026-01-05', supervisor_since: '2025-01-01', joined_on: '2024-01-01', other_sites: [], stored: null, ...over,
})

/** One person (Ana Cruz, e1) on the list; `rows` and `people` say the rest about them. */
export function tabData(over: Partial<SupervisorsTabData> = {}, computed: Partial<ComputedSupervisorRow> = {}): SupervisorsTabData {
  const row = computedRow(computed)
  return {
    today: '2026-10-14',
    detachmentName: 'Omega Ortigas',
    supervisors: [{ id: 'e1', full_name: 'Ana Cruz', employee_type: 'supervisor', status: 'on_duty' }],
    assignedSupervisors: [{ employee_id: 'e1', position: row.position, shift: row.shift, promotion_order_label: null, start_date: '2025-01-01', status: 'on_duty' }],
    postedUnassigned: [],
    rows: [row],
    headcount: { ds_count: 2, ns_count: 1 },
    headcountScope: { kind: 'own' },
    tiers: [],
    audit: [],
    headChips: {},
    saGroupHint: null,
    // The amounts on file are the ones the computed row carries.
    people: { e1: detail({ stored: { client_subsidized: row.client_subsidized, agency_subsidized: row.agency_subsidized, standard_override: row.standard_override } }) },
    changes: [],
    dayOff: null,
    ...over,
  }
}
