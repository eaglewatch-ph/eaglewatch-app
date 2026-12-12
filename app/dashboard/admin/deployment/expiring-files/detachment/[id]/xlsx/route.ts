// app/dashboard/admin/deployment/expiring-files/detachment/[id]/xlsx/route.ts
//
// The per-detachment chase list as an Excel workbook — the download behind the chase page's "Download Excel" button. Same gate, same loader,
// same `?types=` document selection and the same rows as the page and the PDF beside it (lib/doc201/chase-xlsx.ts builds the sheet).
// Route handlers do NOT run the segment's layout, so the deployment-section view gate is re-applied here exactly like the sibling
// detachment/[id]/pdf route: plain requireAdmin would let an admin restricted out of the deployment section fetch what the page bounces
// them from.

import { NextResponse } from 'next/server'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { getDoc201LastImport } from '@/lib/doc201/read'
import { buildChaseListRows } from '@/lib/doc201/chase-list'
import { loadDetachmentDocRows } from '../../../overview/queries'
import {
  parseDocSelection, selectionDocKeys, docSelectionScopeLabel, docSelectionFileSuffix,
} from '@/lib/doc201/doc-selection'
import { buildChaseWorkbook } from '@/lib/doc201/chase-xlsx'
import { xlsxErrorResponse } from '@/lib/pdf/error-response'
import { lastImportDataAsOfLabel } from '@/lib/doc201/freshness-labels'

// ExcelJS is a Node library.
export const runtime = 'nodejs'
// Query-param driven (?types=) and personal data: never statically cached across filters or callers.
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

  // The same selection drives the rows, the columns, the scope line and the filename.
  const selection = parseDocSelection(new URL(req.url).searchParams.get('types'))
  const typesFilter = selectionDocKeys(selection)
  const today = todayPHT()
  const [{ rows, unavailable }, lastImport] = await Promise.all([
    loadDetachmentDocRows(id, today, undefined, typesFilter ?? undefined),
    getDoc201LastImport(supabase),
  ])
  // A failed read is not "nobody to chase": never print an empty sheet for it.
  if (unavailable) return new NextResponse('Could not load the chase list. Try again.', { status: 503, headers: { 'Content-Type': 'text/plain' } })
  // Guards with an expired, not-filed or due-soon document, worst-first — the same people the PDF lists.
  const list = buildChaseListRows(rows, typesFilter)

  const workbook = buildChaseWorkbook({
    detachmentName: det.name ?? '(unnamed detachment)',
    scopeLabel: docSelectionScopeLabel(selection),
    generatedOn: formatPhtDateTime(new Date(), 'medium'),
    dataAsOfLabel: lastImportDataAsOfLabel(lastImport),
    docKeys: selection.keys,
    list,
    rowsById: new Map(rows.map((r) => [r.guard.id, r])),
  })
  const buffer = await workbook.xlsx.writeBuffer()

  const safeName = (det.name ?? 'detachment').replace(/[^\w-]+/g, '-').replace(/"/g, '')
  const filename = `201-compliance-${safeName}${docSelectionFileSuffix(selection)}-${today}.xlsx`

  return new NextResponse(new Uint8Array(buffer as ArrayBuffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

/** The button is a plain <a download>: an unhandled throw would download Next's raw 500. Catch everything except Next control-flow errors
 *  (redirect/notFound re-throw inside xlsxErrorResponse) and answer fixed text. */
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return xlsxErrorResponse('/dashboard/admin/deployment/expiring-files/detachment/[id]/xlsx', err)
  }
}
