// app/dashboard/admin/deployment/expiring-files/hard-copies/pdf/route.tsx
//
// The Hard copies pack PDF behind the Overview "Hard copies outstanding" card: the originals HR still lacks for documents on file (not
// expired), as a guard x document grid per site. ?det=<id> = that one site's sheet; ?det=<id>,<id>,... = a cover index + one page-run per
// chosen site; no ?det= = every site that owes something. `?types=` is the same per-document include-list as the chase pack, `?paper=legal`
// the same paper switch. `?layout=list` (needs `?det=`; the title is derived from the chosen sites, there is no `?label=`) = ONE compiled table over the chosen sites ("Guard Name - Detachment") instead of
// the cover + page-run per site. Route handlers do NOT run the segment layout, so the deployment-section view gate is re-applied here, exactly like the sibling bring-originals / print-pack PDF routes. The compliance pack (print-pack/pdf) lists expired documents only.

import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { loadHardCopySites } from '@/lib/doc201/hard-copies-load'
import HardCopies201Pdf, { HardCopiesList201Pdf, HardCopiesPack201Pdf } from '@/lib/doc201/pdf/HardCopies201Pdf'
import { parsePaperParam } from '@/lib/doc201/pdf/paper'
import { parseDocSelection, docSelectionScopeLabel, docSelectionFileSuffix } from '@/lib/doc201/doc-selection'
import { DET_SELECTION_ERROR, LIST_NEEDS_SELECTION_ERROR, parseDetParam, parseLayoutParam } from '@/lib/doc201/chase-downloads'
import { loadCompiledListTitle } from '@/lib/doc201/compiled-list-title-server'
import { pdfErrorResponse } from '@/lib/pdf/error-response'

// @react-pdf/renderer needs fs to read fonts/images — Edge runtime can't host it.
export const runtime = 'nodejs'
// A pack over every site is as heavy as the chase pack.
export const maxDuration = 300
// Query-param driven and personal data: never statically cached across filters or callers.
export const dynamic = 'force-dynamic'

const text = (body: string, status: number) =>
  new NextResponse(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })

async function handleGET(req: Request): Promise<Response> {
  await requireAdminSection('deployment')
  const sp = new URL(req.url).searchParams
  // Present-but-malformed, empty or over the cap is a fixed 400 rather than a pack that silently widens to every site.
  const det = parseDetParam(sp.get('det'))
  if (!det.ok) return text(DET_SELECTION_ERROR, 400)
  // Anything but `list` is the existing layout (same stance as ?paper=). The compiled list needs a selection: refused before any heavy read.
  const layout = parseLayoutParam(sp.get('layout'))
  if (layout === 'list' && det.ids === null) return text(LIST_NEEDS_SELECTION_ERROR, 400)
  const selection = parseDocSelection(sp.get('types'))
  const paper = parsePaperParam(sp.get('paper'))
  const today = todayPHT()
  const supabase = await createClient()

  // The compiled list's title is derived from the chosen stores (never from the URL), read alongside the sites.
  const [sites, label] = await Promise.all([
    loadHardCopySites(supabase, { today, detachmentIds: det.ids, selection }),
    layout === 'list' && det.ids ? loadCompiledListTitle(supabase, det.ids) : Promise.resolve(null),
  ])
  const single = det.ids?.length === 1
  if (single && sites.length === 0) return text('Detachment not found', 404)
  // `?layout=list` wins over the one-site sheet: an SA group of a single store still asks for its compiled list.
  const compiled = layout === 'list'

  const common = {
    generatedOn: formatPhtDateTime(new Date(), 'medium'),
    scopeLabel: docSelectionScopeLabel(selection),
    paper,
    docKeys: selection.keys,
  }
  const buffer = await renderToBuffer(
    compiled
      ? <HardCopiesList201Pdf data={{ ...common, sites, label }} />
      : single ? <HardCopies201Pdf data={{ ...common, site: sites[0] }} /> : <HardCopiesPack201Pdf data={{ ...common, sites }} />,
  )
  // `-site` for one sheet, `-sel<N>` for a ticked selection, `-pack` for every site; `-legal` only for the non-default paper.
  const scope = single ? '-site' : det.ids ? `-pack-sel${det.ids.length}` : '-pack'
  // `-list` marks the compiled layout so it can't be mistaken for the page-per-site pack in the downloads folder.
  const filename = `201-hard-copies${scope}${docSelectionFileSuffix(selection)}${paper === 'LEGAL' ? '-legal' : ''}${compiled ? '-list' : ''}-${today}.pdf`
  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${filename}"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

/** PDF routes open in a new tab via plain <a>: catch everything except Next control-flow errors (pdfErrorResponse re-throws those). */
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/admin/deployment/expiring-files/hard-copies/pdf', err)
  }
}
