// app/dashboard/admin/deployment/expiring-files/missing/queries.ts
import { createClient } from '@/lib/supabase/server'
import { listDocumentTypes } from '@/lib/employees/document-types'
import {
  computeMissingByType,
  computeMissingByDetachment,
  type EmployeeLite,
  type HeldKey,
  type MissingByDetachment,
  type MissingByType,
  type RequiredType,
} from '@/lib/employees/missing-docs'
import {
  partitionComplianceScope,
  type ComplianceScopeExclusions,
} from '@/lib/employees/document-compliance-scope'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectInChunks } from '@/lib/supabase/chunked-in'

/**
 * Shared loader for required types / active employees / held records — the
 * expensive part (paging ~11k employees + held records) runs exactly once
 * per call and feeds the per-type and per-detachment summaries alike via
 * the single `loadMissingDashboard` export below.
 */
async function loadMissingInputs(opts: { detachmentId?: string; employeeId?: string }): Promise<{
  required: RequiredType[]
  employees: EmployeeLite[]
  held: HeldKey[]
  excluded: ComplianceScopeExclusions
}> {
  const supabase = await createClient()
  const required: RequiredType[] = (await listDocumentTypes())
    .filter((t) => t.is_required)
    .map((t) => ({ id: t.id, key: t.key, label: t.label, applies_to: t.applies_to }))

  // Active employees (optionally scoped to a detachment); narrow to the
  // compliance denominator in JS.
  // Page past PostgREST's per-request cap — the unscoped workforce is ~2k rows
  // (>1000 default), so a single select would silently undercount coverage.
  // guard_code rides this scan purely to spot seeded fixtures;
  // license_expiry_date for the LESC held-key synthesis below.
  const empRows = await fetchAllRows<any>(() => {
    let q = (supabase as any)
      .from('employees')
      .select('id, guard_code, status, detachment_id, license_expiry_date')
    if (opts.detachmentId) q = q.eq('detachment_id', opts.detachmentId)
    if (opts.employeeId) q = q.eq('id', opts.employeeId)
    return q.order('id', { ascending: true })
  })
  // Drops permanently-out staff (as before) AND the two cohorts that sit in
  // `employees` without being subject to 201 document requirements: seeded
  // TEST* demo fixtures and office/training-only staff. Neither carries a
  // single employee_document_record, so left in they counted as missing EVERY
  // required type — inflating all 7 by exactly 21 (19 fixtures + 2 office
  // staff). Security Licence read 27 missing when only 6 real guards lacked
  // one. The ranking below also loses one row entirely (a detachment whose
  // only staff were fixtures); the other 13 fixture-hosting detachments keep
  // their row with corrected guard/missing counts.
  const { inScope: employeesAll, excluded } = partitionComplianceScope(empRows)

  // Supervisor ids (detachment_supervisors) — page all (can approach the cap).
  // Order by the unique (employee_id, detachment_id) pair so OFFSET paging has a
  // total key (employee_id alone is non-unique → boundary skips at >1000 rows).
  const supRows = await fetchAllRows<any>(() =>
    (supabase as any).from('detachment_supervisors').select('employee_id')
      .order('employee_id', { ascending: true }).order('detachment_id', { ascending: true }),
  )
  const supSet = new Set(supRows.map((s) => s.employee_id))
  const employees: EmployeeLite[] = employeesAll.map((e) => ({
    id: e.id,
    isSupervisor: supSet.has(e.id),
    detachmentId: e.detachment_id ?? null,
  }))

  // Held records (employee_id, document_type_id) for the required types only
  // (~6 type ids → safe to .in()). NEVER .in() a big employee-id list: when a
  // detachment is scoped, narrow by the employee's detachment via the embedded
  // INNER join instead (mirrors page.tsx's employees!employee_id!inner pattern).
  // Page all rows — held records across the workforce can exceed the cap.
  const typeIds = required.map((t) => t.id)
  if (typeIds.length === 0) return { required, employees, held: [], excluded }

  const recSelect = opts.detachmentId
    ? 'employee_id, document_type_id, employees!employee_id!inner(detachment_id)'
    : 'employee_id, document_type_id'
  const recRows = await fetchAllRows<any>(() => {
    let q = (supabase as any)
      .from('employee_document_records')
      .select(recSelect)
      .in('document_type_id', typeIds)
      // A pending renewal submission on a missing doc creates a STUB row
      // (expiry NULL + pending_renewal_id set). That stub is an unverified
      // claim, not a held document — counting it would silently drop the
      // guard off this compliance dashboard before any admin review. Guard
      // stays "missing" until approval writes the real record (final-review
      // finding, PR #721).
      .is('pending_renewal_id', null)
      // Order by the PK (total key) so OFFSET paging never skips/duplicates a
      // held record at a page boundary — employee_id alone is non-unique (one
      // row per type), which would corrupt heldSet and under-report coverage.
      .order('id', { ascending: true })
    if (opts.detachmentId) q = q.eq('employees.detachment_id', opts.detachmentId)
    if (opts.employeeId) q = q.eq('employee_id', opts.employeeId)
    return q
  })
  const held: HeldKey[] = recRows.map((r) => ({ employeeId: r.employee_id, typeId: r.document_type_id }))

  // Security licence is a required type, but its expiry does NOT live in
  // employee_document_records — it lives on employees.license_expiry_date
  // (see lib/doc201/expiry.ts DOC201_LESC_KEY). Held-ness therefore has to be
  // synthesized from the column, or every guard counts as missing it: there
  // are zero security_license records, so before this the dashboard reported
  // the ENTIRE active workforce (~2,005) as missing a licence — a 100% false
  // positive that no import could clear, because imports write the column.
  const lescType = required.find((t) => t.key === 'security_license')
  if (lescType) {
    for (const e of employeesAll) {
      if (e.license_expiry_date != null) held.push({ employeeId: e.id, typeId: lescType.id })
    }
  }

  return { required, employees, held, excluded }
}

/** Resolve detachment names for a set of MissingByDetachment rows (null → 'Unassigned', unknown id → 'Unknown'). */
async function namedDetachmentRows(rows: MissingByDetachment[]): Promise<MissingByDetachmentNamed[]> {
  const ids = [...new Set(rows.map((r) => r.detachmentId).filter((id): id is string => id !== null))]
  const nameById = new Map<string, string>()
  if (ids.length > 0) {
    const supabase = await createClient()
    const detRows = await selectInChunks<{ id: string; name: string }>(ids, (chunk) =>
      (supabase as any).from('detachments').select('id, name').in('id', chunk),
    )
    for (const d of detRows) nameById.set(d.id, d.name)
  }
  return rows.map((r) => ({
    ...r,
    detachmentName: r.detachmentId === null ? 'Unassigned' : (nameById.get(r.detachmentId) ?? 'Unknown'),
  }))
}

export type MissingByDetachmentNamed = MissingByDetachment & { detachmentName: string }

/**
 * Loader for the Missing docs tab — pages the workforce ONCE and derives
 * both the per-type table and the per-detachment league table from the
 * same `{required, employees, held}` inputs. Deliberately the ONLY export:
 * separate per-table loaders would each re-run the ~11k-row workforce
 * scan, doubling the page's data cost.
 */
export async function loadMissingDashboard(opts: { detachmentId?: string; employeeId?: string } = {}): Promise<{
  byType: MissingByType[]
  byDetachment: MissingByDetachmentNamed[]
  typeLabels: Record<string, string>
  /** document_types.key per required type id - the Documents filter maps it onto the grid's vocabulary (lib/doc201/missing-selection.ts). */
  typeKeys: Record<string, string>
  excluded: ComplianceScopeExclusions
}> {
  const { required, employees, held, excluded } = await loadMissingInputs(opts)
  const byType = computeMissingByType(required, employees, held)
  const byDetachmentRaw = computeMissingByDetachment(required, employees, held)
  const typeLabels: Record<string, string> = Object.fromEntries(required.map((t) => [t.id, t.label]))
  const typeKeys: Record<string, string> = Object.fromEntries(required.map((t) => [t.id, t.key]))
  const byDetachment = await namedDetachmentRows(byDetachmentRaw)
  return { byType, byDetachment, typeLabels, typeKeys, excluded }
}
