// app/dashboard/admin/manhour/dmc/[detachment_id]/[period_code]/load-scan-history.ts
// Reads what the signed-copy history needs beyond the live sheets: the redone (voided) sheets of this store and period, and the
// signed copies of every sheet, live or redone. A redone sheet is voided, never deleted, and its copies stay (the owner decided
// old scans are never removed). Any read error comes back as `failed: true`, never as a shorter list.
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import type { ScanRecord, VoidedSheet } from './scan-history-rows'

export async function loadScanHistory(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sb: any,
  { detachmentId, periodCode, liveSheetIds }: { detachmentId: string; periodCode: string; liveSheetIds: string[] },
): Promise<{ voidedSheets: VoidedSheet[]; scans: ScanRecord[]; failed: boolean }> {
  let voidedSheets: VoidedSheet[]
  try {
    // paged (h18): every redo adds a voided row, so the count has no upper bound
    voidedSheets = await fetchAllRows<VoidedSheet>(() =>
      sb.from('dmc_documents').select('id, period_type, voided_at')
        .eq('detachment_id', detachmentId).eq('period_code', periodCode).not('voided_at', 'is', null))
  } catch {
    return { voidedSheets: [], scans: [], failed: true }
  }
  const sheetIds = [...liveSheetIds, ...voidedSheets.map((d) => d.id)]
  try {
    // chunked + paged (h12/h18): a chunk error throws, never a shorter list
    const scans = await selectAllInChunks<ScanRecord>(sheetIds, (chunk) =>
      sb.from('dmc_signed_scans').select('id, document_id, path, signed_by_name, signed_at, sign_method, source, uploaded_at').in('document_id', chunk))
    return { voidedSheets, scans, failed: false }
  } catch {
    return { voidedSheets, scans: [], failed: true }
  }
}
