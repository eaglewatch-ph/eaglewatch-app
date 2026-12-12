// app/dashboard/admin/deployment/expiring-files/detachment/[id]/pdf/route.tsx
//
// Letterhead "print-pack" PDF for one detachment's 201 File compliance —
// the download behind the dedicated detachment page's "Download PDF" button
// (PR3 Task 10). Route handlers do NOT run the segment's layout, so this
// re-applies the deployment-section view gate itself (mirrors
// arrival-soundoffs/export/route.ts) — plain requireAdmin would let an
// admin restricted out of the deployment section fetch the PDF the page
// itself bounces them from.

import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { todayPHT } from '@/lib/datetime/pht'
import { getDoc201LastImport } from '@/lib/doc201/read'
import { loadDetachmentDocRows } from '../../../overview/queries'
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
// Query-param driven (?types=, ?paper=) — never statically cache across filters.
export const dynamic = 'force-dynamic'

async function handleGET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  await requireAdminSection('deployment')
  const { id } = await params
  const supabase = await createClient()

  const { data: det, error } = await (supabase as any)
    .from('detachments')
    .select('id, name')
    .eq('id', id)
    .maybeSingle()
  if (error || !det) {
    return new NextResponse('Detachment not found', { status: 404, headers: { 'Content-Type': 'text/plain' } })
  }

  const sp = new URL(req.url).searchParams
  // `?types=` is the per-document include-list (grid keys + optional `other`): the rows, the scope label and the
  // filename all follow the SAME selection (lib/doc201/doc-selection.ts).
  const selection = parseDocSelection(sp.get('types'))
  const typesFilter = selectionDocKeys(selection)
  const paper = parsePaperParam(sp.get('paper'))
  const today = todayPHT()
  const [{ rows, unavailable }, lastImport] = await Promise.all([
    loadDetachmentDocRows(id, today, undefined, typesFilter ?? undefined),
    getDoc201LastImport(supabase),
  ])
  // A failed read is not "nobody to chase": never print an empty sheet for it.
  if (unavailable) return new NextResponse('Could not load the chase list. Try again.', { status: 503, headers: { 'Content-Type': 'text/plain' } })
  // ONE row per guard — not the three route-split matrices this used to print, which repeated 44% of their rows across sections. Guards with
  // an expired, not-filed or due-soon document, worst-first; paper originals are NOT here (owner 2026-11-12: the Hard copies pack has them).
  // `?types=` narrows which documents can produce a need rather than dropping sections.
  const { rows: chaseRows, counts } = buildChasePdfRows({ docRows: rows, typesFilter })

  const data = {
    detachmentName: det.name ?? '(unnamed detachment)',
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
  const safeName = (det.name ?? 'detachment').replace(/[^\w-]+/g, '-').replace(/"/g, '')
  // `-legal` only, never `-letter`: LETTER is the default, so its filename is
  // unchanged from before `?paper=` existed.
  const paperSuffix = paper === 'LEGAL' ? '-legal' : ''
  const filename = `201-compliance-${safeName}${docSelectionFileSuffix(selection)}${paperSuffix}-${today}.pdf`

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
    return pdfErrorResponse('/dashboard/admin/deployment/expiring-files/detachment/[id]/pdf', err)
  }
}
