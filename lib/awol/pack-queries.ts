// lib/awol/pack-queries.ts
// Loads the batch's attached notices + re-mail riders in the normalized shape
// buildPackManifest consumes. Shared by the transmittal generator, the
// envelope-sheet route, and the print-pack assembler so all three list the
// same rows. Only recorded letters: notices with approved_at, riders with
// remailed_at. A letter the system refused can stay attached to an approved
// batch (its detach failed) and must never be mailed.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import type { PackNoticeInput, PackRiderInput } from '@/lib/awol/print-pack'

const EMPLOYEE_COLS = 'full_name, address_street, address_barangay, address_city, address_postal_code'

export async function loadPackInputs(
  batchId: string,
): Promise<{ notices: PackNoticeInput[]; riders: PackRiderInput[] }> {
  const sb: any = createAdminClient()
  const [nRes, rRes] = await Promise.all([
    sb.from('awol_notices')
      // pii-read: service-role — admin client; every caller sits behind the deployment section (canViewSection / requireAdminSectionEdit)
      .select(`id, sequence, registry_receipt_no, pdf_path, address_snapshot, awol_cases(employees(${EMPLOYEE_COLS}))`)
      .eq('awol_batch_id', batchId)
      .not('approved_at', 'is', null),
    sb.from('awol_notice_remails')
      // pii-read: service-role — admin client; every caller sits behind the deployment section (canViewSection / requireAdminSectionEdit)
      .select(`id, notice_id, registry_receipt_no, pdf_path, address_snapshot, awol_notices(sequence, awol_cases(employees(${EMPLOYEE_COLS})))`)
      .eq('batch_id', batchId)
      .not('remailed_at', 'is', null),
  ])
  if (nRes.error) console.error('[awol] pack notice query failed', { error: nRes.error })
  if (rRes.error) console.error('[awol] pack rider query failed', { error: rRes.error })

  const notices: PackNoticeInput[] = ((nRes.data ?? []) as any[]).map((n) => ({
    id: n.id,
    sequence: n.sequence,
    registry_receipt_no: n.registry_receipt_no ?? null,
    pdf_path: n.pdf_path ?? null,
    address_snapshot: n.address_snapshot ?? null,
    employee: n.awol_cases?.employees ?? null,
  }))

  const riders: PackRiderInput[] = ((rRes.data ?? []) as any[]).map((r) => ({
    id: r.id,
    notice_id: r.notice_id,
    sequence: r.awol_notices?.sequence ?? 0,
    registry_receipt_no: r.registry_receipt_no ?? null,
    pdf_path: r.pdf_path ?? null,
    address_snapshot: r.address_snapshot ?? null,
    employee: r.awol_notices?.awol_cases?.employees ?? null,
  }))

  return { notices, riders }
}
