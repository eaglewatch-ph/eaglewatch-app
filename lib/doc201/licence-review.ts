// lib/doc201/licence-review.ts
//
// "Is a licence renewal in review for this guard?" for the profile banners (spec 5.7): a Security License record whose pending_renewal_id
// is set, the SAME marker the Overview calendar and doc201_licence_due_rows use. The caller passes its own session client (supervisor /
// admin RLS reads employee_document_records). A failed read answers false: the banner then shows without the waiting note, it never hides.

type LicenceReviewClient = { from: (table: string) => any }

export async function loadLicenceRenewalInReview(supabase: LicenceReviewClient, employeeId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('employee_document_records')
    .select('id, document_types!inner(key)')
    .eq('employee_id', employeeId)
    .eq('document_types.key', 'security_license')
    .not('pending_renewal_id', 'is', null)
    .limit(1)
  if (error) {
    // Ids and the error code only (no row data, no message text).
    console.error('[licence-banner] renewal-in-review read failed', { employeeId, code: error.code ?? null })
    return false
  }
  return Array.isArray(data) && data.length > 0
}
