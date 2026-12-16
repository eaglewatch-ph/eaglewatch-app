// Shared synthetic fixtures for the per-document selection route tests (PDF routes, print pack, Excel). Synthetic names only.
import { buildGuardDocRows, type Doc201Guard } from '@/lib/doc201/portal-rows'
import type { Doc201GridKey } from '@/lib/doc201/expiry'

export const TODAY = '2026-11-09'

const guard = (id: string, fullName: string, code: string): Doc201Guard => ({
  id, fullName, guardCode: code, position: 'Security Guard', employeeType: 'guard', detachmentId: 'd1', detachmentName: 'Det One',
})
const rec = (employeeId: string, docKey: Doc201GridKey, expiryDate: string) => ({ employeeId, docKey, expiryDate })

/** g1: Drug Test + NBI both expired. g2: ONLY Drug Test is a gap (everything else current). */
export function chaseFixtureRows() {
  const guards = [guard('g1', 'Alpha Guard', '1001'), guard('g2', 'Bravo Guard', '1002')]
  const far = '2027-12-31'
  const records = [
    rec('g1', 'drug_test', '2026-10-01'), rec('g1', 'nbi_clearance', '2026-09-01'),
    rec('g2', 'drug_test', '2026-10-05'),
    // everything else current so only the gaps above exist
    ...(['neuro_psych', 'barangay_clearance', 'police_clearance', 'medical_cert', 'chest_xray', 'training_sbr', 'lesc'] as Doc201GridKey[])
      .flatMap((k) => ['g1', 'g2'].map((id) => rec(id, k, far))),
    rec('g2', 'nbi_clearance', far),
  ]
  return buildGuardDocRows(guards, records, TODAY)
}

export const copy = (employee_id: string, guard_name: string, doc_key: string, doc_label: string) => ({
  employee_id, guard_name, guard_code: employee_id, detachment_id: 'd1', detachment_name: 'Det One', doc_key, doc_label,
  record_id: `r-${employee_id}-${doc_key}`, hard_receipt_id: null, lane: 'current', lane_state: 'active', possession: 'with_guard', deadline: 'none', promised_by: null,
})

/** Bring-original projection rows: g1 owes Drug Test, NBI and a NON-grid document; g2 owes Drug Test. */
export const COPY_ROWS = [
  copy('g1', 'Alpha Guard', 'drug_test', 'Drug Test'),
  copy('g1', 'Alpha Guard', 'nbi_clearance', 'NBI'),
  copy('g1', 'Alpha Guard', 'pagibig_mdf', 'Pag-IBIG MDF'),
  copy('g2', 'Bravo Guard', 'drug_test', 'Drug Test'),
]

export const ALL_BUT_DRUG = 'neuro_psych,nbi_clearance,barangay_clearance,police_clearance,medical_cert,chest_xray,training_sbr,lesc'
