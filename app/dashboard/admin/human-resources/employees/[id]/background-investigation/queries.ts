// app/dashboard/admin/human-resources/employees/[id]/background-investigation/queries.ts
import { createClient } from '@/lib/supabase/server'
import { readFailed } from '../read-status'
import type { CharacterReference } from '@/lib/employee-profile/background-investigation'

export type BackgroundInvestigation = {
  id: string
  nbi_clearance_date: string | null
  nbi_clearance_number: string | null
  nbi_expiry_date: string | null
  police_clearance_date: string | null
  police_clearance_number: string | null
  barangay_clearance_date: string | null
  drug_test_date: string | null
  drug_test_result: string | null
  neighborhood_check_done: boolean
  neighborhood_findings: string | null
  character_references: CharacterReference[]
  conducted_by: string | null
  overall_status: string
  findings_summary: string | null
  completed_at: string | null
  attachment_path: string | null
  created_by_name: string
}

/** `null` = the read failed (the tab shows an alert instead of a list); `[]` is a real "none on file". */
export async function listBackgroundInvestigations(employeeId: string): Promise<BackgroundInvestigation[] | null> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await (supabase as any)
    .from('employee_background_investigations')
    .select(`
      id, nbi_clearance_date, nbi_clearance_number, nbi_expiry_date,
      police_clearance_date, police_clearance_number, barangay_clearance_date,
      drug_test_date, drug_test_result, neighborhood_check_done, neighborhood_findings,
      character_references, conducted_by, overall_status, findings_summary, completed_at,
      attachment_url, creator:profiles!created_by(full_name)
    `)
    .eq('employee_id', employeeId)
    .order('created_at', { ascending: false })
  if (readFailed(res) || !res.data) return null
  return (res.data as Record<string, unknown>[]).map((r) => ({
    id: String(r.id),
    nbi_clearance_date: r.nbi_clearance_date ? String(r.nbi_clearance_date) : null,
    nbi_clearance_number: r.nbi_clearance_number ? String(r.nbi_clearance_number) : null,
    nbi_expiry_date: r.nbi_expiry_date ? String(r.nbi_expiry_date) : null,
    police_clearance_date: r.police_clearance_date ? String(r.police_clearance_date) : null,
    police_clearance_number: r.police_clearance_number ? String(r.police_clearance_number) : null,
    barangay_clearance_date: r.barangay_clearance_date ? String(r.barangay_clearance_date) : null,
    drug_test_date: r.drug_test_date ? String(r.drug_test_date) : null,
    drug_test_result: r.drug_test_result ? String(r.drug_test_result) : null,
    neighborhood_check_done: Boolean(r.neighborhood_check_done),
    neighborhood_findings: r.neighborhood_findings ? String(r.neighborhood_findings) : null,
    character_references: (r.character_references as CharacterReference[] | null) ?? [],
    conducted_by: r.conducted_by ? String(r.conducted_by) : null,
    overall_status: String(r.overall_status),
    findings_summary: r.findings_summary ? String(r.findings_summary) : null,
    completed_at: r.completed_at ? String(r.completed_at) : null,
    attachment_path: r.attachment_url ? String(r.attachment_url) : null,
    created_by_name: (r.creator as { full_name?: string } | null)?.full_name ?? '—',
  }))
}
