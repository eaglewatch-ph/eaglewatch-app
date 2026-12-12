// app/dashboard/admin/deployment/expiring-files/movement-summary/pdf/route.tsx
//
// Letterhead management report PDF comparing the two most recent committed
// 201-list imports — the download behind the Overview tab's Movement
// Summary "Download PDF" button (PR3 Task 11). Route handlers do NOT run
// the segment's layout, so this re-applies the deployment-section view
// gate itself (mirrors detachment/[id]/pdf/route.tsx) — the on-screen
// button only shows when ≥2 committed imports exist, but this route must
// not trust that: it recomputes the same null-guard server-side.

import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { todayPHT } from '@/lib/datetime/pht'
import { getCommittedBatches, loadMovementSummary } from '../../overview/queries'
import MovementSummaryPdf, { type MovementSummaryPdfData } from '@/lib/doc201/pdf/MovementSummaryPdf'
import { pdfErrorResponse } from '@/lib/pdf/error-response'

// @react-pdf/renderer needs fs to read fonts/images — Edge runtime can't host it.
export const runtime = 'nodejs'

async function handleGET(): Promise<Response> {
  await requireAdminSection('deployment')

  const batches = await getCommittedBatches(2)
  const movement = await loadMovementSummary(batches)
  if (!movement) {
    return NextResponse.json(
      { error: 'Movement summary needs at least two committed imports.' },
      { status: 409 },
    )
  }

  const data: MovementSummaryPdfData = {
    generatedOn: todayPHT(),
    prevLabel: movement.prevLabel,
    currLabel: movement.currLabel,
    summary: movement.summary,
  }

  const buffer = await renderToBuffer(<MovementSummaryPdf data={data} />)
  const filename = `201-movement-${movement.currLabel}.pdf`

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
    return pdfErrorResponse('/dashboard/admin/deployment/expiring-files/movement-summary/pdf', err)
  }
}
