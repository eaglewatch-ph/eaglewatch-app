// app/dashboard/admin/manhour/dmc/[detachment_id]/[period_code]/scan-history-rows.ts
// Turns the signed-copy rows of every sheet of this store and period (live AND redone) into the rows the history shows.
// Pure: the page reads the rows and mints the one-hour links, this only decides what each row says.
import type { DmcScanHistoryRow } from './DmcScanHistory'

export type ScanRecord = {
  id: string
  document_id: string
  path: string
  signed_by_name: string | null
  signed_at: string
  sign_method: string
  source: string
  uploaded_at: string
}
export type LiveSheet = { id: string; period_type: string; signed_pdf_path: string | null }
export type VoidedSheet = { id: string; period_type: string; voided_at: string | null }

export function buildScanHistoryRows({ scans, liveSheets, voidedSheets, urlByPath }: {
  scans: ScanRecord[]
  liveSheets: LiveSheet[]
  voidedSheets: VoidedSheet[]
  urlByPath: ReadonlyMap<string, string | null>
}): DmcScanHistoryRow[] {
  const live = new Map(liveSheets.map((d) => [d.id, d]))
  const voided = new Map(voidedSheets.map((d) => [d.id, d]))
  return [...scans]
    .sort((a, b) => (a.uploaded_at < b.uploaded_at ? 1 : a.uploaded_at > b.uploaded_at ? -1 : 0))
    .map((r): DmcScanHistoryRow => {
      const base = {
        id: r.id, signedBy: r.signed_by_name, signedAt: r.signed_at, method: r.sign_method, source: r.source,
        uploadedAt: r.uploaded_at, url: urlByPath.get(r.path) ?? null,
      }
      const old = voided.get(r.document_id)
      // a copy of a sheet that was redone: kept for good, never "current" (no live sheet points at it)
      if (old) return { ...base, type: old.period_type, current: false, fromVoidedSheet: true, sheetVoidedAt: old.voided_at }
      const doc = live.get(r.document_id)
      return { ...base, type: doc?.period_type ?? 'payroll', current: doc?.signed_pdf_path === r.path }
    })
}
