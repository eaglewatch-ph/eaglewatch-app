// The Security License record's dates, shown read-only on the Supervisor Profile tab. The record is edited on the HR
// Documents tab (doc201_manual_record_write); this module only reads it, with the page's cookie-based session client.

/** What the page knows about the Security License record. `known: false` = the read failed: the tab says nothing rather
 *  than claim "no record". Plain serialisable data (crosses the RSC boundary). */
export type LicenseRecordFact =
  | { known: false }
  | { known: true; record: { issueDate: string | null; expiryDate: string | null } | null }

type LicenseRecordClient = {
  from: (table: string) => any
}

export async function loadLicenseRecordFact(supabase: LicenseRecordClient, employeeId: string): Promise<LicenseRecordFact> {
  // Unique per (employee, type), so maybeSingle is exact.
  const { data, error } = await supabase
    .from('employee_document_records')
    .select('id, issue_date, expiry_date, document_types!inner(key)')
    .eq('employee_id', employeeId)
    .eq('document_types.key', 'security_license')
    .maybeSingle()
  if (error) {
    // Ids and the error code only (no row data, no message text that could echo values).
    console.error('[employee-profile] security licence record read failed', { employeeId, code: error.code ?? null })
    return { known: false }
  }
  if (!data) return { known: true, record: null }
  return {
    known: true,
    record: {
      issueDate: (data.issue_date as string | null) ?? null,
      expiryDate: (data.expiry_date as string | null) ?? null,
    },
  }
}
