// app/dashboard/admin/deployment/expiring-files/print-pack/pdf/route.tsx
//
// Bulk letterhead "chase pack": every detachment with expired or expiring
// 201 documents in one PDF (cover index + one page-run per detachment) — the
// download behind the Overview ranked table's "Print pack" button. Route
// handlers do NOT run the segment's layout, so this re-applies the
// deployment-section view gate itself (same reasoning as the sibling
// detachment/[id]/pdf route).

import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { todayPHT } from '@/lib/datetime/pht'
import { getDoc201LastImport } from '@/lib/doc201/read'
import { loadAllDetachmentDocRows } from '../../overview/queries'
import BulkChase201Pdf, { type BulkChase201PdfData } from '@/lib/doc201/pdf/BulkChase201Pdf'
import CompiledChase201Pdf from '@/lib/doc201/pdf/CompiledChase201Pdf'
import { buildChasePdfRows, compileChasePdfRows, sumChaseCounts } from '@/lib/doc201/pdf/chase-pdf-rows'
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import {
  parseDocSelection, selectionDocKeys, docSelectionScopeLabel, docSelectionFileSuffix,
} from '@/lib/doc201/doc-selection'
import { parsePaperParam } from '@/lib/doc201/pdf/paper'
import { parseMinGuardsParam } from '@/lib/doc201/pdf/pack-scope'
import { DET_SELECTION_ERROR, LIST_NEEDS_SELECTION_ERROR, parseDetParam, parseLayoutParam } from '@/lib/doc201/chase-downloads'
import { loadCompiledListTitle } from '@/lib/doc201/compiled-list-title-server'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { lastImportDataAsOfLabel } from '@/lib/doc201/freshness-labels'

// @react-pdf/renderer needs fs to read fonts/images — Edge runtime can't host it.
export const runtime = 'nodejs'
// ~230 detachments × two tables is the heaviest render in the app — give it
// the same ceiling as the long-running crons.
export const maxDuration = 300
// Query-param driven (?types=, ?paper=, ?minGuards=, ?det=, ?layout=) — never statically cache across filters.
export const dynamic = 'force-dynamic'

async function handleGET(req: Request): Promise<Response> {
  await requireAdminSection('deployment')
  const supabase = await createClient()
  const today = todayPHT()

  const sp = new URL(req.url).searchParams
  // `?det=<uuid>,<uuid>` restricts the pack to the ticked detachments (the Overview / Missing tables' multi-select). Absent = every
  // detachment, as always; present-but-malformed, empty or over the cap is a fixed 400 rather than a pack that silently widens.
  const det = parseDetParam(sp.get('det'))
  if (!det.ok) {
    return new NextResponse(DET_SELECTION_ERROR, { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })
  }
  // `?layout=list` = ONE compiled table over every chosen guard ("Guard Name - Detachment"), no cover and no page per store; anything else is
  // the page-run pack (same stance as ?paper=: an unknown value degrades, it never 400s). The list needs a selection (its title is derived from
  // the chosen stores), so it is refused here, before any heavy read. There is no `?label=`: an old link carrying one is simply ignored.
  const layout = parseLayoutParam(sp.get('layout'))
  if (layout === 'list' && det.ids === null) {
    return new NextResponse(LIST_NEEDS_SELECTION_ERROR, { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })
  }
  // `?types=` is the per-document include-list (grid keys + optional `other`): the rows, the scope label and the
  // filename all follow the SAME selection (lib/doc201/doc-selection.ts).
  const selection = parseDocSelection(sp.get('types'))
  const typesFilter = selectionDocKeys(selection)
  const paper = parsePaperParam(sp.get('paper'))
  // Cuts PAGES, not load time: you can't know a site's chase-guard count until
  // its chase list is built, so `minGuards` can only be applied downstream of
  // the read below — every one of the ~230 detachments is still fetched and
  // built regardless of the threshold. Scoping shrinks the render (fewer
  // `<Page>`s to lay out), not the query.
  const minGuards = parseMinGuardsParam(sp.get('minGuards'))
  const [groups, lastImport, title] = await Promise.all([
    loadAllDetachmentDocRows(today, typesFilter ?? undefined, det.ids ?? undefined),
    getDoc201LastImport(supabase),
    layout === 'list' && det.ids ? loadCompiledListTitle(supabase, det.ids) : Promise.resolve(null),
  ])
  // Every detachment prints the same one-row-per-guard list with the same columns, so the pack never flips layout between pages — and a
  // guard whose documents span two chase routes is listed once, not twice.
  const built = groups.map((g) => ({ detachmentName: g.detachmentName, ...buildChasePdfRows({ docRows: g.rows, typesFilter }) }))
  const data: BulkChase201PdfData = {
    generatedOn: formatPhtDateTime(new Date(), 'medium'),
    dataAsOfLabel: lastImportDataAsOfLabel(lastImport),
    scopeLabel: docSelectionScopeLabel(selection),
    paper,
    minGuards,
    // One matrix column per SELECTED document, in grid order, the same on every site's page.
    docKeys: selection.keys,
    // Nothing to chase: no page and no cover line.
    detachments: built.filter((d) => d.rows.length > 0),
  }

  const buffer = await renderToBuffer(
    layout === 'list'
      ? (
        <CompiledChase201Pdf
          data={{
            generatedOn: data.generatedOn, dataAsOfLabel: data.dataAsOfLabel, scopeLabel: data.scopeLabel, paper, docKeys: data.docKeys, label: title,
            counts: sumChaseCounts(data.detachments), rows: compileChasePdfRows(data.detachments),
          }}
        />
      )
      : <BulkChase201Pdf data={data} />,
  )
  // `?minGuards=` scopes which sites get a PAGE; the compiled list has none, so it neither applies nor marks the name.
  const scopeSuffix = minGuards > 1 && layout !== 'list' ? `-min${minGuards}` : ''
  // `-legal` only, never `-letter`: LETTER is the default, so its filename is
  // unchanged from before `?paper=` existed — only the non-default size marks
  // itself, same asymmetry as `scopeSuffix` above.
  const paperSuffix = paper === 'LEGAL' ? '-legal' : ''
  // `-sel<N>`: a ticked selection can never be mistaken for the full pack in the downloads folder.
  const detSuffix = det.ids ? `-sel${det.ids.length}` : ''
  // `-list` marks the compiled layout so it can't be mistaken for the page-per-store pack in the downloads folder.
  const listSuffix = layout === 'list' ? '-list' : ''
  const filename = `201-chase-pack${docSelectionFileSuffix(selection)}${detSuffix}${scopeSuffix}${paperSuffix}${listSuffix}-${today}.pdf`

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
    return pdfErrorResponse('/dashboard/admin/deployment/expiring-files/print-pack/pdf', err)
  }
}
