// lib/awol/print-pack.ts
// Pure core of the AWOL combined print pack (PR10): the manifest that fixes
// row ordering + address resolution for the transmittal, the envelope sheet,
// AND the pack's letter collation — one list, three faces — plus the pdf-lib
// buffer merge. No I/O here; loading lives in lib/awol/pack-queries.ts and
// assembly in lib/awol/print-pack-server.ts.
import { PDFDocument } from 'pdf-lib'
import { buildAddress, type AwolAddress } from '@/lib/awol/address-complete'

export type PackEmployee = AwolAddress & { full_name: string | null }

export type PackNoticeInput = {
  id: string
  sequence: number
  registry_receipt_no: string | null
  pdf_path: string | null
  /** Address the stored letter was rendered with — authoritative for the
   *  whole pack so the envelope/transmittal can never disagree with the
   *  letter inside the envelope. Live columns are the fallback only. */
  address_snapshot: string | null
  employee: PackEmployee | null
}

export type PackRiderInput = PackNoticeInput & { notice_id: string }

export type PackRow = {
  kind: 'notice' | 'remail'
  /** awol_notices.id for notices; awol_notice_remails.id for riders */
  id: string
  sequence: number
  name: string
  address: string
  pdfPath: string | null
  /** Real receipt when encoded; 'Notice #N' / 'Notice #N (re-mail)' placeholder otherwise */
  registryReceipt: string
}

function resolveAddress(snapshot: string | null, e: PackEmployee | null): string {
  const snap = (snapshot ?? '').trim()
  if (snap) return snap
  if (!e) return '—'
  return buildAddress(e) || '—'
}

/** Single source of truth for pack row ordering: notices by sequence asc,
 *  then guard name, then id (all deterministic); riders after all notices,
 *  by rider id. Transmittal row N = pack letter N = envelope card N. */
export function buildPackManifest(notices: PackNoticeInput[], riders: PackRiderInput[]): PackRow[] {
  const noticeRows: PackRow[] = [...notices]
    .sort((a, b) =>
      a.sequence - b.sequence
      || (a.employee?.full_name ?? '').localeCompare(b.employee?.full_name ?? '')
      || a.id.localeCompare(b.id),
    )
    .map((n) => ({
      kind: 'notice' as const,
      id: n.id,
      sequence: n.sequence,
      name: n.employee?.full_name ?? '—',
      address: resolveAddress(n.address_snapshot, n.employee),
      pdfPath: n.pdf_path,
      registryReceipt: n.registry_receipt_no ?? `Notice #${n.sequence}`,
    }))

  const riderRows: PackRow[] = [...riders]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((r) => ({
      kind: 'remail' as const,
      id: r.id,
      sequence: r.sequence,
      name: r.employee?.full_name ?? '—',
      address: resolveAddress(r.address_snapshot, r.employee),
      pdfPath: r.pdf_path,
      registryReceipt: r.registry_receipt_no ?? `Notice #${r.sequence} (re-mail)`,
    }))

  return [...noticeRows, ...riderRows]
}

/** Concatenate PDF buffers into one document, preserving order. */
export async function mergePdfBuffers(buffers: Uint8Array[]): Promise<Uint8Array> {
  const out = await PDFDocument.create()
  for (const buf of buffers) {
    const src = await PDFDocument.load(buf)
    const pages = await out.copyPages(src, src.getPageIndices())
    for (const page of pages) out.addPage(page)
  }
  return await out.save()
}
