// app/dashboard/admin/deployment/accessibility/chase-pack/xlsx/route.ts
//
// The Accessibility chase pack as ONE Excel workbook, the spreadsheet twin of chase-pack/pdf: same gate, same loader, same `?det=` include-list
// (detachment ids and/or `none`; absent = every detachment with something to chase). Sheet "All guards" + one sheet per detachment.

import { NextResponse } from 'next/server'
import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { xlsxErrorResponse } from '@/lib/pdf/error-response'
import { loadChaseGuards, filterChaseByDetachments } from '@/lib/accessibility/chase-loader'
import { loadGuardSignIns } from '@/lib/accessibility/loader'
import { buildChasePackData, chasePackFilename, parseChasePackParams } from '@/lib/accessibility/chase-pack-data'
import { buildAccessibilityChaseWorkbook } from '@/lib/accessibility/chase-xlsx'

// ExcelJS is a Node library.
export const runtime = 'nodejs'
export const maxDuration = 300
// Query-param driven and personal data: never statically cached across filters or callers.
export const dynamic = 'force-dynamic'

async function handleGET(req: Request): Promise<Response> {
  const access = await requireAdminSection('deployment')
  if (!access.isAdmin) redirect('/dashboard')

  const params = parseChasePackParams(new URL(req.url).searchParams)
  if (!params.ok) {
    return new NextResponse(params.error, { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })
  }
  const chase = filterChaseByDetachments(await loadChaseGuards(), params.keys)
  // The pack's Reason for a Never submitted guard is WHY: read their last sign-ins (a full pass, the pack lists every one).
  const signIns = await loadGuardSignIns(chase.guards.filter((g) => g.bucket === 'never'))
  const data = buildChasePackData(chase, { generatedOn: formatPhtDateTime(new Date(), 'medium'), today: todayPHT(), paper: params.paper, signIns, order: params.keys })
  const workbook = buildAccessibilityChaseWorkbook({ generatedOn: data.generatedOn, detachments: data.detachments })
  const buffer = await workbook.xlsx.writeBuffer()

  return new NextResponse(new Uint8Array(buffer as ArrayBuffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${chasePackFilename(params, todayPHT(), 'xlsx')}"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

/** The button downloads a blob: an unhandled throw would save Next's raw 500. Catch everything except Next control-flow errors. */
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return xlsxErrorResponse('/dashboard/admin/deployment/accessibility/chase-pack/xlsx', err)
  }
}
