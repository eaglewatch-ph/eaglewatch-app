// lib/awol/print-pack-server.ts
// Assembles the combined print pack (PR10): stored transmittal bytes + every
// stored letter PDF (byte-identical to the approved legal artifacts — never
// re-rendered) + a freshly rendered envelope sheet, merged into one PDF.
// Fail-loud policy: a letter that can't be loaded aborts the pack with the
// guard named — never silently omit a letter, or the transmittal row numbers
// would misalign with the physical collation.
import 'server-only'
import React from 'react'
import { renderToBuffer } from '@react-pdf/renderer'
import { createAdminClient } from '@/lib/supabase/admin'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import { buildPackManifest, mergePdfBuffers } from '@/lib/awol/print-pack'
import { loadPackInputs } from '@/lib/awol/pack-queries'
import { generateAndStoreTransmittal } from '@/lib/awol/transmittal-generate'
import { EnvelopeSheetPdf } from '@/lib/awol/envelope-sheet'

export type PrintPackResult =
  | { ok: true; buffer: Uint8Array; filename: string }
  | { ok: false; status: 404 | 409 | 500; error: string }

export async function assemblePrintPack(batchId: string): Promise<PrintPackResult> {
  const sbAdmin: any = createAdminClient()

  const { data: batch } = await sbAdmin
    .from('awol_batches')
    .select('id, week_of, status, transmittal_pdf_path')
    .eq('id', batchId)
    .maybeSingle()
  if (!batch) return { ok: false, status: 404, error: 'Batch not found.' }
  if (batch.status !== 'approved' && batch.status !== 'printed') {
    return { ok: false, status: 409, error: 'Approve the batch first — the print pack contains only approved letters.' }
  }

  const inputs = await loadPackInputs(batchId)
  const manifest = buildPackManifest(inputs.notices, inputs.riders)
  if (manifest.length === 0) {
    return { ok: false, status: 409, error: 'No approved letters in this batch.' }
  }

  const missingPdf = manifest.filter((r) => !r.pdfPath)
  if (missingPdf.length > 0) {
    return {
      ok: false, status: 409,
      error: `Letter PDF missing for: ${missingPdf.map((m) => m.name).join(', ')} — re-run Generate on the Weekly Batch tab.`,
    }
  }

  const download = async (storagePath: string): Promise<Uint8Array | null> => {
    const { data, error } = await sbAdmin.storage.from('awol-letters').download(storagePath)
    if (error || !data) return null
    return new Uint8Array(await data.arrayBuffer())
  }

  // Transmittal — stored bytes; its generation is fire-and-forget at approve
  // time and can have failed, so regenerate once if missing.
  let transmittalPath: string | null = batch.transmittal_pdf_path
  let transmittalBytes = transmittalPath ? await download(transmittalPath) : null
  if (!transmittalBytes) {
    transmittalPath = await generateAndStoreTransmittal(batchId)
    transmittalBytes = transmittalPath ? await download(transmittalPath) : null
  }
  if (!transmittalBytes) {
    return { ok: false, status: 409, error: 'The transmittal PDF could not be generated — retry, or check the batch on the Weekly Batch tab.' }
  }

  const letters = await Promise.all(
    manifest.map(async (row) => ({ row, bytes: await download(row.pdfPath!) })),
  )
  const failedDownloads = letters.filter((l) => !l.bytes)
  if (failedDownloads.length > 0) {
    return {
      ok: false, status: 409,
      error: `Could not load the stored letter PDF for: ${failedDownloads
        .map((f) => `${f.row.name} (Notice #${f.row.sequence}${f.row.kind === 'remail' ? ', re-mail' : ''})`)
        .join(', ')}.`,
    }
  }

  let envelopeBuffer: Buffer
  try {
    // React.createElement in a .ts file — cast satisfies renderToBuffer's DocumentProps constraint
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    envelopeBuffer = await renderToBuffer(React.createElement(EnvelopeSheetPdf, { rows: manifest }) as any)
  } catch (err: any) {
    console.error('[awol-print-pack] envelope sheet render failed', { batchId, error: err })
    return { ok: false, status: 500, error: userFacingDbError(err, 'Could not render the envelope sheet. Please try again.') }
  }

  try {
    const merged = await mergePdfBuffers([
      transmittalBytes,
      ...letters.map((l) => l.bytes!),
      new Uint8Array(envelopeBuffer),
    ])
    return { ok: true, buffer: merged, filename: `awol-print-pack-${batch.week_of}.pdf` }
  } catch (err: any) {
    console.error('[awol-print-pack] pack merge failed', { batchId, error: err })
    return { ok: false, status: 500, error: userFacingDbError(err, 'Could not merge the print pack PDF. Please try again.') }
  }
}
