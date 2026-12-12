// app/dashboard/admin/deployment/biometrics/export-pdf/route.tsx
// PDF export endpoint for biometric violations.
// Mirrors the DAR print route pattern: nodejs runtime, admin guard, renderToBuffer.

import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { requireAdmin } from '@/lib/auth'
import { loadAllForExport } from '../export-loader'
import { BiometricViolationsPdf } from '@/lib/dashboard/export/pdf/BiometricViolationsPdf'
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { todayPHT } from '@/lib/datetime/pht'

export const runtime = 'nodejs'

async function handleGET(req: Request) {
  await requireAdmin()

  const url = new URL(req.url)
  const sp = url.searchParams

  const searchParams: Record<string, string | undefined> = {
    batch:  sp.get('batch')  ?? undefined,
    det:    sp.get('det')    ?? undefined,
    status: sp.get('status') ?? undefined,
  }

  const rows = await loadAllForExport({ searchParams })

  // Cap PDF to 1000 rows to keep render time reasonable.
  const pdfRows = rows.slice(0, 1000)

  const generatedAt = new Date()
    .toISOString()
    .slice(0, 16)
    .replace('T', ' ')

  const filterNote = rows.length > 1000 ? 'first 1000 rows' : undefined

  const buffer = await renderToBuffer(
    <BiometricViolationsPdf
      rows={pdfRows}
      generatedAt={generatedAt}
      filterNote={filterNote}
    />
  )

  const dateStr = todayPHT()
  const filename = `biometric-violations-${dateStr}.pdf`

  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${filename}"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

/** PDF routes open in a new tab via plain <a> — an unhandled throw shows
 *  Next's raw 500. Catch everything except Next control-flow errors
 *  (redirect/notFound re-throw inside pdfErrorResponse). */
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/admin/manhour/biometrics/export-pdf', err)
  }
}
