// app/dashboard/supervisors-portal/expiring-files/chase-list/xlsx/route.ts
//
// Portal-side chase-list Excel workbook for one detachment — the Excel twin of ../pdf/route.tsx, behind the roster's "Download Excel"
// link. Same gate (requireSupervisorOrAdmin), the same IDOR check (a supervisor may only download detachments in their own scope; 404 not 403
// so the route does not confirm out-of-scope detachments), the same loader and `?types=` selection, and the SAME sheet as the admin
// workbook (admin/deployment/expiring-files/detachment/[id]/xlsx; lib/doc201/chase-xlsx.ts builds it).
// Route handlers do NOT run the segment layout, so the gate must live here.

import { NextResponse, type NextRequest } from 'next/server'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { getDoc201LastImport } from '@/lib/doc201/read'
import { buildChaseListRows } from '@/lib/doc201/chase-list'
import { loadDetachmentDocRows } from '@/app/dashboard/admin/deployment/expiring-files/overview/queries'
import {
  parseDocSelection, selectionDocKeys, docSelectionScopeLabel, docSelectionFileSuffix,
} from '@/lib/doc201/doc-selection'
import { buildChaseWorkbook } from '@/lib/doc201/chase-xlsx'
import { xlsxErrorResponse } from '@/lib/pdf/error-response'
import { lastImportDataAsOfLabel } from '@/lib/doc201/freshness-labels'

// ExcelJS is a Node library.
export const runtime = 'nodejs'
// Query-param driven (?det=, ?types=) and personal data: never statically cached across detachments, filters or callers.
export const dynamic = 'force-dynamic'

function notFound(msg: string) {
  return new NextResponse(msg, { status: 404, headers: { 'Content-Type': 'text/plain' } })
}

async function handleGET(req: NextRequest): Promise<Response> {
  const access = await requireSupervisorOrAdmin()
  const det = req.nextUrl.searchParams.get('det')
  if (!det) return notFound('No detachment specified.')

  // IDOR guard, identical to the portal PDF route.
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

  // The same selection drives the rows, the columns, the scope line and the filename.
  const selection = parseDocSelection(req.nextUrl.searchParams.get('types'))
  const typesFilter = selectionDocKeys(selection)
  const today = todayPHT()
  const [{ rows, unavailable }, lastImport] = await Promise.all([
    loadDetachmentDocRows(det, today, undefined, typesFilter ?? undefined),
    // Service role (the read rules of the import batches name the admin tier): the role and site checks above are the only gate.
    getDoc201LastImport(createAdminClient()),
  ])
  // A failed read is not "nobody to chase": never print an empty sheet for it.
  if (unavailable) return new NextResponse('Could not load the chase list. Try again.', { status: 503, headers: { 'Content-Type': 'text/plain' } })
  // Guards with an expired, not-filed or due-soon document, worst-first — the same people the PDF lists.
  const list = buildChaseListRows(rows, typesFilter)

  const workbook = buildChaseWorkbook({
    detachmentName: detRow.name ?? '(unnamed detachment)',
    scopeLabel: docSelectionScopeLabel(selection),
    generatedOn: formatPhtDateTime(new Date(), 'medium'),
    dataAsOfLabel: lastImportDataAsOfLabel(lastImport),
    docKeys: selection.keys,
    list,
    rowsById: new Map(rows.map((r) => [r.guard.id, r])),
  })
  const buffer = await workbook.xlsx.writeBuffer()

  const safeName = (detRow.name ?? 'detachment').replace(/[^\w-]+/g, '-').replace(/"/g, '')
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

/** The link is a plain <a download>: an unhandled throw would download Next's raw 500. Catch everything except Next control-flow errors
 *  (redirect/notFound re-throw inside xlsxErrorResponse) and answer fixed text. */
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return xlsxErrorResponse('/dashboard/supervisors-portal/expiring-files/chase-list/xlsx', err)
  }
}
