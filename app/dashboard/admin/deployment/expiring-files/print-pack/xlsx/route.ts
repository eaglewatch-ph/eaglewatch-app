// app/dashboard/admin/deployment/expiring-files/print-pack/xlsx/route.ts
//
// The bulk chase pack as ONE Excel workbook — the spreadsheet twin of print-pack/pdf behind the Overview / Missing tables' "Excel" buttons.
// Same gate (route handlers do not run the segment layout, so the deployment-section view gate is re-applied), same loader, same
// `?types=` document selection, same `?minGuards=` scope, same `?det=` include-list (absent = every detachment with something to chase).
//
// Sheet 1 "All guards" lists every chosen guard with the Detachment first (frozen, filterable); then one sheet per detachment in the
// single-detachment layout (lib/doc201/chase-xlsx.ts). `?minGuards=` follows the PDF: it only decides which detachments get a sheet of
// their own, "All guards" always carries everyone.

import { NextResponse } from 'next/server'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { getDoc201LastImport } from '@/lib/doc201/read'
import { buildChaseListRows } from '@/lib/doc201/chase-list'
import { loadAllDetachmentDocRows } from '../../overview/queries'
import { parseMinGuardsParam } from '@/lib/doc201/pdf/pack-scope'
import {
  parseDocSelection, selectionDocKeys, docSelectionScopeLabel, docSelectionFileSuffix,
} from '@/lib/doc201/doc-selection'
import { buildChasePackWorkbook } from '@/lib/doc201/chase-xlsx'
import { DET_SELECTION_ERROR, parseDetParam } from '@/lib/doc201/chase-downloads'
import { xlsxErrorResponse } from '@/lib/pdf/error-response'
import { lastImportDataAsOfLabel } from '@/lib/doc201/freshness-labels'

// ExcelJS is a Node library.
export const runtime = 'nodejs'
// Whole-table reads (~2k guards) — the same ceiling as the PDF pack.
export const maxDuration = 300
// Query-param driven and personal data: never statically cached across filters or callers.
export const dynamic = 'force-dynamic'

async function handleGET(req: Request): Promise<Response> {
  await requireAdminSection('deployment')

  const sp = new URL(req.url).searchParams
  const det = parseDetParam(sp.get('det'))
  if (!det.ok) {
    return new NextResponse(DET_SELECTION_ERROR, { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })
  }
  const selection = parseDocSelection(sp.get('types'))
  const typesFilter = selectionDocKeys(selection)
  const minGuards = parseMinGuardsParam(sp.get('minGuards'))
  const supabase = await createClient()
  const today = todayPHT()

  const [groups, lastImport] = await Promise.all([
    loadAllDetachmentDocRows(today, typesFilter ?? undefined, det.ids ?? undefined),
    getDoc201LastImport(supabase),
  ])

  const workbook = buildChasePackWorkbook({
    scopeLabel: docSelectionScopeLabel(selection),
    generatedOn: formatPhtDateTime(new Date(), 'medium'),
    dataAsOfLabel: lastImportDataAsOfLabel(lastImport),
    docKeys: selection.keys,
    detachments: groups.map((g) => ({
      detachmentName: g.detachmentName,
      list: buildChaseListRows(g.rows, typesFilter),
      rowsById: new Map(g.rows.map((r) => [r.guard.id, r])),
    })),
    sheetMinGuards: minGuards,
  })
  const buffer = await workbook.xlsx.writeBuffer()

  const detSuffix = det.ids ? `-sel${det.ids.length}` : ''
  const scopeSuffix = minGuards > 1 ? `-min${minGuards}` : ''
  const filename = `201-chase-pack${docSelectionFileSuffix(selection)}${detSuffix}${scopeSuffix}-${today}.xlsx`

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
    return xlsxErrorResponse('/dashboard/admin/deployment/expiring-files/print-pack/xlsx', err)
  }
}
