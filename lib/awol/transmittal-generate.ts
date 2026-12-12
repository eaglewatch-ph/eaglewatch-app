// lib/awol/transmittal-generate.ts
// Post-office transmittal generation — extracted from batch/actions.ts (PR10)
// so the print-pack route can regenerate a missing transmittal. Rows now come
// from buildPackManifest: snapshot-first addresses + deterministic ordering,
// shared with the envelope sheet and the combined print pack.
import 'server-only'
import React from 'react'
import { renderToBuffer } from '@react-pdf/renderer'
import { createAdminClient } from '@/lib/supabase/admin'
import { TransmittalPdf, type TransmittalData } from '@/lib/awol/transmittal-template'
import { getAwolSettings } from '@/lib/awol/settings'
import { buildPackManifest } from '@/lib/awol/print-pack'
import { loadPackInputs } from '@/lib/awol/pack-queries'

/** Generate and store the transmittal PDF for the batch. Returns the storage
 *  path, or null on any failure (callers treat it as fire-and-forget). */
export async function generateAndStoreTransmittal(batchId: string): Promise<string | null> {
  const sbAdmin: any = createAdminClient()
  let batchRes: any, inputs: Awaited<ReturnType<typeof loadPackInputs>>, settings: Awaited<ReturnType<typeof getAwolSettings>>
  try {
    ;[batchRes, inputs, settings] = await Promise.all([
      sbAdmin.from('awol_batches').select('week_of').eq('id', batchId).maybeSingle()
        .then((r: any) => r.data),
      loadPackInputs(batchId),
      // Throws on a failed read: a mailing list must not print with blank signatories or the default postage.
      getAwolSettings(),
    ])
  } catch (e) {
    console.error('[awol] transmittal reads', { error: e })
    return null
  }
  if (!batchRes) return null

  const rows = buildPackManifest(inputs.notices, inputs.riders)
    .map((r, i) => ({ no: i + 1, registryReceipt: r.registryReceipt, name: r.name, address: r.address }))

  const transmittalData: TransmittalData = {
    date: batchRes.week_of,
    companyTin: settings.companyTin,
    postOfficeAddressee: settings.postOfficeAddressee,
    rows,
    signatories: {
      preparedByName:  settings.deploymentOfficerName,
      preparedByTitle: settings.deploymentOfficerTitle,
      notedByName:     settings.deploymentManagerName,
      notedByTitle:    settings.deploymentManagerTitle,
    },
  }

  let buffer: Buffer
  try {
    // React.createElement in a .ts file — cast satisfies renderToBuffer's DocumentProps constraint
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    buffer = await renderToBuffer(React.createElement(TransmittalPdf, { data: transmittalData }) as any)
  } catch { return null }

  const pdfPath = `transmittal/${batchId}.pdf`
  const { error } = await sbAdmin.storage
    .from('awol-letters').upload(pdfPath, buffer, { contentType: 'application/pdf', upsert: true })
  if (error) return null

  await sbAdmin.from('awol_batches').update({
    transmittal_pdf_path: pdfPath,
    postage_count: rows.length,
    postage_total: rows.length * (settings.postageRateCents / 100),
  }).eq('id', batchId)

  return pdfPath
}
