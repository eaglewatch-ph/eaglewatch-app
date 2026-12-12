import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import type { ActivityEvent } from './types'

const nm = (m: Map<string,string>, id?: string | null) => (id && m.get(id)) || ''
const det = (m: Map<string,string>, id?: string | null) => (id && m.get(id)) || 'Unknown detachment'

export function normalizeMovementAudit(row: any, names: Map<string,string>, dets: Map<string,string>): ActivityEvent | null {
  const guard = nm(names, row.new_row?.guard_id) || 'a guard'
  const detName = det(dets, row.new_row?.detachment_id)
  const href = `/dashboard/admin/deployment/guard-movement?focus=${row.movement_id}`
  const base = { actorName: nm(names, row.changed_by), subtitle: detName, href, classification: 'deployment' as const, occurredAt: row.changed_at }
  if (row.op === 'insert') {
    const mt = row.new_row?.movement_type
    return { id: `mvaudit:${row.id}:filed`, type: 'movement_filed', title: `${(mt && MOVEMENT_LABEL[mt]) ?? mt ?? 'Movement'} filed for ${guard}`, ...base }
  }
  if (row.op === 'update' && Array.isArray(row.changed_fields) && row.changed_fields.includes('review_status')) {
    const rs = row.new_row?.review_status
    if (rs === 'acknowledged') return { id: `mvaudit:${row.id}:ack`, type: 'movement_acknowledged', title: `Movement acknowledged for ${guard}`, ...base }
    if (rs === 'flagged') return { id: `mvaudit:${row.id}:flag`, type: 'movement_flagged', title: `Movement flagged for ${guard}`, ...base }
  }
  if (row.op === 'update' && Array.isArray(row.changed_fields) && row.changed_fields.includes('cancelled_at') && row.new_row?.cancelled_at) {
    return { id: `mvaudit:${row.id}:cancel`, type: 'movement_cancelled', title: `Movement cancelled for ${guard}`, ...base }
  }
  return null
}

export function normalizeRequestAudit(
  row: any,
  reqMeta: Record<string, { request_type: string; subject_guard_id: string | null; detachment_id: string | null }>,
  names: Map<string,string>, dets: Map<string,string>,
): ActivityEvent | null {
  const meta = reqMeta[row.request_id]
  if (!meta) return null
  const guard = nm(names, meta.subject_guard_id) || 'a guard'
  const href = `/dashboard/admin/deployment/guard-request?focus=${row.request_id}`
  const base = { actorName: nm(names, row.actor_id), subtitle: det(dets, meta.detachment_id), href, classification: 'deployment' as const, occurredAt: row.occurred_at }
  const label = meta.request_type.replace(/_/g, ' ')
  switch (row.to_status) {
    case 'pending':  return { id: `rqaudit:${row.id}:filed`, type: 'request_filed', title: `${label} requested for ${guard}`, ...base }
    case 'approved': return { id: `rqaudit:${row.id}:appr`, type: 'request_approved', title: `${label} approved for ${guard}`, ...base }
    case 'flagged':  return { id: `rqaudit:${row.id}:flag`, type: 'request_flagged', title: `${label} flagged for ${guard}`, ...base }
    case 'cancelled':return { id: `rqaudit:${row.id}:cxl`, type: 'request_cancelled', title: `${label} cancelled for ${guard}`, ...base }
    default: return null
  }
}

export function normalizeBiometricViolation(row: any, names: Map<string,string>, dets: Map<string,string>): ActivityEvent {
  return {
    id: `bioviol:${row.id}:detected`, type: 'biometric_violation',
    occurredAt: row.created_at, actorName: '',
    title: `Biometric violation: ${String(row.violation_type).replace(/_/g,' ')} — ${nm(names, row.guard_id) || 'a guard'}`,
    subtitle: det(dets, row.detachment_id),
    href: '/dashboard/admin/deployment/biometrics', classification: 'discipline',
  }
}

export function normalizeIasFiled(row: any, names: Map<string,string>, dets: Map<string,string>): ActivityEvent {
  return {
    id: `ias:${row.id}:filed`, type: 'ias_filed',
    occurredAt: row.filed_at ?? row.created_at, actorName: nm(names, row.filed_by),
    title: `Discipline case filed (${row.blotter_case_no ?? 'IAS'}) — ${nm(names, row.guard_id) || 'a guard'}`,
    subtitle: det(dets, row.detachment_id),
    href: '/dashboard/admin/discipline-cases', classification: 'discipline',
  }
}

export function normalizeDarEscalation(row: any, _n: Map<string,string>, dets: Map<string,string>): ActivityEvent {
  return {
    id: `daresc:${row.detachment_id}:${row.work_date}`, type: 'dar_escalation',
    occurredAt: row.fired_at, actorName: '',
    title: `DAR escalation — no report by deadline`,
    subtitle: `${det(dets, row.detachment_id)} · ${row.work_date}`,
    href: `/dashboard/admin/manhour/dar?det=${row.detachment_id}`, classification: 'deployment',
  }
}

export function normalizeDeparture(row: any, names: Map<string,string>, dets: Map<string,string>): ActivityEvent {
  return {
    id: `ep:${row.id}:exit`, type: 'employee_departure',
    occurredAt: row.created_at, actorName: '',
    title: `${nm(names, row.employee_id) || 'A guard'} — ${row.exit_reason}`,
    subtitle: det(dets, row.detachment_id),
    href: row.employee_id ? `/dashboard/admin/human-resources/employees/${row.employee_id}` : '/dashboard/admin/human-resources/employees',
    classification: 'deployment',
  }
}

export function normalizeHire(row: any, names: Map<string,string>, dets: Map<string,string>): ActivityEvent {
  return {
    id: `ep:${row.id}:hire`, type: 'employee_hired',
    occurredAt: row.created_at, actorName: '',
    title: `${nm(names, row.employee_id) || 'A guard'} — new hire`,
    subtitle: det(dets, row.detachment_id),
    href: row.employee_id ? `/dashboard/admin/human-resources/employees/${row.employee_id}` : '/dashboard/admin/human-resources/employees',
    classification: 'deployment',
  }
}

export function normalizeUir(row: any, names: Map<string,string>, dets: Map<string,string>): ActivityEvent {
  return {
    id: `uir:${row.id}:filed`, type: 'uir_filed',
    occurredAt: row.created_at, actorName: nm(names, row.submitted_by),
    title: `UIR ${row.uir_ref ?? ''} — ${String(row.incident_type ?? 'incident').replace(/_/g,' ')}`.trim(),
    subtitle: det(dets, row.detachment_id),
    href: `/dashboard/reports/securityassistant/uir/${row.id}`, classification: 'sa',
  }
}

export function normalizeInspection(row: any, names: Map<string,string>, dets: Map<string,string>): ActivityEvent {
  const isSp = row._source === 'sp' || row._source === 'ps_sp'
  // A dated SP row (visit_date set) is stamped at the visit start (inspected_at) and titled "Store inspection"; a legacy SP row
  // (inspected_at = submitted_at) keeps "Inspection submitted". A DET row keeps its title (it carries the violation count) but is stamped at
  // inspected_at too (the visit start for a dated row, the filing time for an undated one). The event id stays stable.
  const dated = isSp && row.visit_date != null
  return {
    id: `insp:${row.id}:submitted`, type: 'inspection_submitted',
    occurredAt: row.inspected_at ?? row.submitted_at, actorName: nm(names, row.submitted_by),
    title: dated
      ? 'Store inspection'
      : `Inspection submitted${typeof row.total_violations === 'number' ? ` · ${row.total_violations} violation(s)` : ''}`,
    subtitle: det(dets, row.detachment_id),
    // qInspections tags each row with the table it came from; each table has
    // its own detail page (sa_inspections_sp is the McDonald's store form,
    // sa_inspections_planet_sports_sp the Planet Sports one).
    href: row._source === 'sp'
      ? `/dashboard/reports/securityassistant/mcdonalds/inspection/${row.id}`
      : row._source === 'ps_sp'
        ? `/dashboard/reports/securityassistant/planet-sports/inspection/${row.id}`
        : `/dashboard/reports/securityassistant/inspection/det/${row.id}`,
    classification: 'sa',
  }
}

export function normalizeDarSubmitted(row: any, _n: Map<string,string>, dets: Map<string,string>): ActivityEvent {
  return {
    id: `dar:${row.id}:submitted`, type: 'dar_submitted',
    occurredAt: row.created_at, actorName: '',
    title: `DAR ${row.draft_or_submitted}`,
    subtitle: `${det(dets, row.detachment_id)} · ${row.work_date} ${row.shift ?? ''}`.trim(),
    href: `/dashboard/admin/manhour/dar?det=${row.detachment_id}`, classification: 'sa',
  }
}

export function normalizeCoverageGrant(row: any, names: Map<string,string>, dets: Map<string,string>): ActivityEvent {
  return {
    id: `cov:${row.id}:granted`, type: 'coverage_granted',
    occurredAt: row.created_at, actorName: nm(names, row.granted_by_user_id),
    title: `Coverage granted${row.covering_employee_id ? ` to ${nm(names, row.covering_employee_id) || 'a supervisor'}` : ''}`,
    subtitle: `${det(dets, row.detachment_id)} · ${row.covering_from}→${row.covering_until}`,
    href: `/dashboard/admin/manhour/dar?det=${row.detachment_id}`, classification: 'sa',
  }
}

// Returns 0-3 events per row (filed always; approved/completed only when
// their timestamp is present) so the stream shows the lifecycle as
// distinct entries rather than collapsing to the latest state.
export function normalizeAugmentation(row: any, names: Map<string,string>, dets: Map<string,string>): ActivityEvent[] {
  const guard = nm(names, row.augmenting_guard_id)
  const kindLabel = row.report_kind === 'temporary_reduction' ? 'Temporary reduction' : 'Augmentation'
  const subject = guard ? ` for ${guard}` : ''
  const detName = det(dets, row.detachment_id)
  const dateRange = `${row.report_date}${row.end_date ? `→${row.end_date}` : ''}`
  const href = `/dashboard/admin/clients/idof/augmentation?kind=${row.report_kind === 'temporary_reduction' ? 'temporary_reduction' : 'augmentation'}`
  // Tenant (20260925100000) — optional, appended inline when present; blank
  // is never flagged (decision 1). Matches the "· detail" chaining used by
  // the queue table / lingering anomaly list.
  const tenantSuffix = row.tenant_name ? ` · ${row.tenant_name}` : ''
  const base = { subtitle: `${detName} · ${dateRange}${tenantSuffix}`, href, classification: 'deployment' as const }

  const events: ActivityEvent[] = [{
    id: `aug:${row.id}:filed`, type: 'augmentation_filed',
    occurredAt: row.created_at, actorName: nm(names, row.submitted_by),
    title: `${kindLabel} filed${subject}`,
    ...base,
  }]

  if ((row.review_status === 'approved' || row.review_status === 'completed') && row.reviewed_at) {
    events.push({
      id: `aug:${row.id}:approved`, type: 'augmentation_approved',
      occurredAt: row.reviewed_at, actorName: nm(names, row.reviewer_id),
      title: `${kindLabel} approved${subject}`,
      ...base,
    })
  }

  if (row.completed_at) {
    events.push({
      id: `aug:${row.id}:completed`, type: 'augmentation_completed',
      occurredAt: row.completed_at, actorName: nm(names, row.completed_by),
      title: `${kindLabel} completed${subject}`,
      ...base,
    })
  }

  return events
}

export function normalizeWebsiteConversion(row: any, names: Map<string,string>, dets: Map<string,string>): ActivityEvent | null {
  const conv = row.meta?.converted
  if (!conv?.detachment_id) return null
  return {
    id: `wlconv:${row.id}`, type: 'website_inquiry_converted',
    occurredAt: conv.at ?? row.created_at, actorName: nm(names, conv.by),
    title: `${row.company || 'A website inquiry'} → client + detachment`,
    subtitle: det(dets, conv.detachment_id),
    href: `/dashboard/admin/clients/detachments/${conv.detachment_id}`,
    classification: 'deployment',
  }
}

export function normalizeWebsiteHire(row: any, names: Map<string,string>, dets: Map<string,string>): ActivityEvent | null {
  const empId = row.meta?.hired_employee_id
  if (!empId) return null
  return {
    id: `wlhire:${row.id}`, type: 'website_application_hired',
    occurredAt: row.meta?.hired_at ?? row.created_at, actorName: nm(names, row.meta?.hired_by),
    title: `${row.full_name || 'A website applicant'} hired → employee`,
    subtitle: nm(names, empId) || 'New employee',
    href: `/dashboard/admin/human-resources/employees/${empId}`,
    classification: 'deployment',
  }
}
