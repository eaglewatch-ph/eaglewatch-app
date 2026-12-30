// app/dashboard/supervisors-portal/expiring-files/chase-list/pdf/route.tsx
//
// Portal-side chase-list PDF for one detachment's 201 File compliance — the
// download behind the roster's "Print chase list" button.
//
// The admin equivalent
// (admin/deployment/expiring-files/detachment/[id]/pdf) is gated by
// requireAdminSection('deployment'), which bounces supervisors — and the
// roster this button lives on is primarily a SUPERVISOR surface. So this route
// re-gates for the portal audience: requireSupervisorOrAdmin plus an explicit
// IDOR check that the requested detachment is one the caller can access.
// Route handlers do NOT run the segment layout, so the gate must live here
// (mirrors supervisors-portal/ddo/pdf/route.ts).

import { NextResponse, type NextRequest } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { todayPHT } from '@/lib/datetime/pht'
import { getDoc201LastImport } from '@/lib/doc201/read'
import { loadDetachmentDocRows } from '@/app/dashboard/admin/deployment/expiring-files/overview/queries'
import Detachment201Pdf from '@/lib/doc201/pdf/Detachment201Pdf'
import { buildChasePdfRows } from '@/lib/doc201/pdf/chase-pdf-rows'
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import {
  parseDocSelection, selectionDocKeys, docSelectionScopeLabel, docSelectionFileSuffix,
} from '@/lib/doc201/doc-selection'
import { parsePaperParam } from '@/lib/doc201/pdf/paper'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { lastImportDataAsOfLabel } from '@/lib/doc201/freshness-labels'

// @react-pdf/renderer needs fs to read fonts/images — Edge runtime can't host it.
export const runtime = 'nodejs'
// Query-param driven (?det=, ?types=, ?paper=), like ddo/pdf — force dynamic so
// it's never statically cached across different detachments or paper sizes.
export const dynamic = 'force-dynamic'

function notFound(msg: string) {
  return new NextResponse(msg, { status: 404, headers: { 'Content-Type': 'text/plain' } })
}

async function handleGET(req: NextRequest): Promise<Response> {
  const access = await requireSupervisorOrAdmin()
  const det = req.nextUrl.searchParams.get('det')
  if (!det) return notFound('No detachment specified.')

  // IDOR guard: a supervisor may only print detachments in their own scope
  // (admins see all). Same shape as the DDO print route. 404 (not 403) so the
  // route does not confirm the existence of out-of-scope detachments.
  if (!access.isAdmin && !access.detachmentIds.includes(det)) {
    return notFound('Detachment not found.')
  }

  const supabase = await createClient()
  const { data: detRow, error } = await (supabase as any)
    .from('detachments')
    .select('id, name')
    .eq('id', det)
    .maybeSingle()
  if (error || !detRow) {
    return notFound('Detachment not found.')
  }

  // `?types=` is the per-document include-list (grid keys + optional `other`): the rows, the scope label and the
  // filename all follow the SAME selection (lib/doc201/doc-selection.ts).
  const selection = parseDocSelection(req.nextUrl.searchParams.get('types'))
  const typesFilter = selectionDocKeys(selection)
  const paper = parsePaperParam(req.nextUrl.searchParams.get('paper'))
  const today = todayPHT()
  const [{ rows, unavailable }, lastImport] = await Promise.all([
    loadDetachmentDocRows(det, today, undefined, typesFilter ?? undefined),
    // Service role (the read rules of the import batches name the admin tier): the role and site checks above are the only gate.
    getDoc201LastImport(createAdminClient()),
  ])
  // A failed read is not "nobody to chase": never print an empty sheet for it.
  if (unavailable) return new NextResponse('Could not load the chase list. Try again.', { status: 503, headers: { 'Content-Type': 'text/plain' } })
  // The same one-row-per-guard chase list the admin sheet prints (documents only, no paper originals) — this route shares the row builder
  // AND the document component, so the supervisor's printout and the admin's are the same sheet.
  const { rows: chaseRows, counts } = buildChasePdfRows({ docRows: rows, typesFilter })

  const data = {
    detachmentName: detRow.name ?? '(unnamed detachment)',
    generatedOn: formatPhtDateTime(new Date(), 'medium'),
    dataAsOfLabel: lastImportDataAsOfLabel(lastImport),
    scopeLabel: docSelectionScopeLabel(selection),
    paper,
    // One matrix column per SELECTED document, in grid order (never inferred from the rows: a document nobody needs chasing today keeps its column).
    docKeys: selection.keys,
    counts,
    rows: chaseRows,
  }

  const buffer = await renderToBuffer(<Detachment201Pdf data={data} />)
  const safeName = (detRow.name ?? 'detachment').replace(/[^\w-]+/g, '-').replace(/"/g, '')
  // `-legal` only, never `-letter`: LETTER is the default, so its filename is
  // unchanged from before `?paper=` existed.
  const paperSuffix = paper === 'LEGAL' ? '-legal' : ''
  const filename = `201-chase-list-${safeName}${docSelectionFileSuffix(selection)}${paperSuffix}-${today}.pdf`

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
    return pdfErrorResponse('/dashboard/supervisors-portal/expiring-files/chase-list/pdf', err)
  }
}
