// app/dashboard/admin/deployment/expiring-files/hard-copies/xlsx/route.ts
//
// The Hard copies pack as ONE Excel workbook — the spreadsheet twin of hard-copies/pdf behind the Overview "Hard copies outstanding" card.
// Same gate (route handlers do not run the segment layout, so the deployment-section view gate is re-applied), same loader, same `?types=`
// document selection, same `?det=` include-list (one or many; absent = every site that owes something). A "Summary" sheet (the card's
// By-detachment table) then one grid sheet per site (lib/doc201/hard-copies-xlsx.ts).

import { NextResponse } from 'next/server'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { loadHardCopySites } from '@/lib/doc201/hard-copies-load'
import { buildHardCopiesWorkbook } from '@/lib/doc201/hard-copies-xlsx'
import { parseDocSelection, docSelectionScopeLabel, docSelectionFileSuffix } from '@/lib/doc201/doc-selection'
import { DET_SELECTION_ERROR, parseDetParam } from '@/lib/doc201/chase-downloads'
import { xlsxErrorResponse } from '@/lib/pdf/error-response'

// ExcelJS is a Node library.
export const runtime = 'nodejs'
// Whole-projection reads (the same ceiling as the PDF pack).
export const maxDuration = 300
// Query-param driven and personal data: never statically cached across filters or callers.
export const dynamic = 'force-dynamic'

const text = (body: string, status: number) =>
  new NextResponse(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })

async function handleGET(req: Request): Promise<Response> {
  await requireAdminSection('deployment')
  const sp = new URL(req.url).searchParams
  const det = parseDetParam(sp.get('det'))
  if (!det.ok) return text(DET_SELECTION_ERROR, 400)
  const selection = parseDocSelection(sp.get('types'))
  const today = todayPHT()
  const supabase = await createClient()

  const sites = await loadHardCopySites(supabase, { today, detachmentIds: det.ids, selection })
  const single = det.ids?.length === 1
  if (single && sites.length === 0) return text('Detachment not found', 404)

  const workbook = buildHardCopiesWorkbook({
    scopeLabel: docSelectionScopeLabel(selection),
    generatedOn: formatPhtDateTime(new Date(), 'medium'),
    docKeys: selection.keys,
    includeOther: selection.other,
    sites,
  })
  const buffer = await workbook.xlsx.writeBuffer()

  const scope = single ? '-site' : det.ids ? `-pack-sel${det.ids.length}` : '-pack'
  const filename = `201-hard-copies${scope}${docSelectionFileSuffix(selection)}-${today}.xlsx`
  return new NextResponse(new Uint8Array(buffer as ArrayBuffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

/** The button downloads a blob: an unhandled throw would save Next's raw 500. Catch everything except Next control-flow errors
 *  (redirect/notFound re-throw inside xlsxErrorResponse) and answer fixed text. */
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return xlsxErrorResponse('/dashboard/admin/deployment/expiring-files/hard-copies/xlsx', err)
  }
}
