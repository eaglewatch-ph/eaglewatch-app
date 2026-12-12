// app/dashboard/supervisors-portal/expiring-files/bring-originals/pdf/route.tsx
//
// Portal-side "Hard copies to bring" checklist for ONE detachment (?det=). Same gate as the sibling chase-list PDF: requireSupervisorOrAdmin
// plus an explicit IDOR check that the detachment is one the caller can access (admins see all); 404, not 403, so it does not confirm that
// an out-of-scope detachment exists. Route handlers do NOT run the segment layout, so the gate lives here.

import { NextResponse, type NextRequest } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { loadBringOriginalLines } from '@/lib/doc201/bring-original-load'
import { buildBringSheets } from '@/lib/doc201/bring-originals-sheet'
import BringOriginalsPdf from '@/lib/doc201/pdf/BringOriginalsPdf'
import { parsePaperParam } from '@/lib/doc201/pdf/paper'
import { parseDocSelection, filterBringLines, docSelectionScopeLabel, docSelectionFileSuffix } from '@/lib/doc201/doc-selection'
import { pdfErrorResponse } from '@/lib/pdf/error-response'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const notFound = (msg: string) => new NextResponse(msg, { status: 404, headers: { 'Content-Type': 'text/plain' } })

async function handleGET(req: NextRequest): Promise<Response> {
  const access = await requireSupervisorOrAdmin()
  const det = req.nextUrl.searchParams.get('det')
  if (!det) return notFound('No detachment specified.')
  if (!access.isAdmin && !access.detachmentIds.includes(det)) return notFound('Detachment not found.')

  const paper = parsePaperParam(req.nextUrl.searchParams.get('paper'))
  // The same `?types=` include-list as the chase lists: an excluded document is not printed as an original to bring.
  const selection = parseDocSelection(req.nextUrl.searchParams.get('types'))
  const today = todayPHT()
  const supabase = await createClient()
  const lines = filterBringLines(await loadBringOriginalLines(supabase, { today, detachmentId: det, withEmployeeTypes: true }), selection)
  const buffer = await renderToBuffer(
    <BringOriginalsPdf data={{ generatedOn: formatPhtDateTime(new Date(), 'medium'), paper, scopeLabel: docSelectionScopeLabel(selection), detachments: buildBringSheets(lines) }} />,
  )
  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="201-hard-copies-to-bring${docSelectionFileSuffix(selection)}${paper === 'LEGAL' ? '-legal' : ''}-${today}.pdf"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/supervisors-portal/expiring-files/bring-originals/pdf', err)
  }
}
