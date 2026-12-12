// app/dashboard/admin/deployment/expiring-files/bring-originals/pdf/route.tsx
//
// "Hard copies to bring" checklist (paper originals HR still lacks) for the admin side: ?det=<detachment id> prints one site, no ?det= prints
// every site that has something outstanding (one page-run each). Route handlers do NOT run the segment layout, so the deployment-section
// view gate is re-applied here, exactly like the sibling chase-pack / detachment PDF routes. The supervisors' copy is
// supervisors-portal/expiring-files/bring-originals/pdf.

import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { UUID_RE } from '@/lib/uuid'
import { loadBringOriginalLines } from '@/lib/doc201/bring-original-load'
import { buildBringSheets } from '@/lib/doc201/bring-originals-sheet'
import BringOriginalsPdf from '@/lib/doc201/pdf/BringOriginalsPdf'
import { parsePaperParam } from '@/lib/doc201/pdf/paper'
import { parseDocSelection, filterBringLines, docSelectionScopeLabel, docSelectionFileSuffix } from '@/lib/doc201/doc-selection'
import { pdfErrorResponse } from '@/lib/pdf/error-response'

// @react-pdf/renderer needs fs to read fonts/images — Edge runtime can't host it.
export const runtime = 'nodejs'
export const maxDuration = 120
export const dynamic = 'force-dynamic'

async function handleGET(req: Request): Promise<Response> {
  await requireAdminSection('deployment')
  const sp = new URL(req.url).searchParams
  const det = sp.get('det')
  if (det && !UUID_RE.test(det)) return new NextResponse('Detachment not found', { status: 404, headers: { 'Content-Type': 'text/plain' } })
  const paper = parsePaperParam(sp.get('paper'))
  // The same `?types=` include-list as the chase lists: an excluded document is not printed as an original to bring.
  const selection = parseDocSelection(sp.get('types'))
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
      'Content-Disposition': `inline; filename="201-hard-copies-to-bring${det ? '-site' : ''}${docSelectionFileSuffix(selection)}${paper === 'LEGAL' ? '-legal' : ''}-${today}.pdf"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

/** PDF routes open in a new tab via plain <a>: catch everything except Next control-flow errors (pdfErrorResponse re-throws those). */
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/admin/deployment/expiring-files/bring-originals/pdf', err)
  }
}
