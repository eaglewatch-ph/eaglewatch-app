// app/dashboard/admin/discipline-cases/export-pdf/route.tsx
// PDF export endpoint for discipline cases.
// Mirrors the biometrics export-pdf route pattern: nodejs runtime, admin guard,
// renderToBuffer.

import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { loadAllForExport, describeExportScope, type ExportScope } from '../export-loader'
import { DisciplineCasesPdf } from '@/lib/dashboard/export/pdf/DisciplineCasesPdf'
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { todayPHT } from '@/lib/datetime/pht'

export const runtime = 'nodejs'

async function handleGET(req: Request) {
  const access = await requireAdminSection('discipline')
  // requireAdminSection also admits a profile with admin_classifications but no admin role; the export loader reads contact numbers with the service-role client.
  if (!access.isAdmin) redirect('/dashboard')

  const url = new URL(req.url)
  const sp = url.searchParams

  // scope=current re-applies the workbench filters server-side (tab/q/status/source/
  // det/sup); default 'all' is the whole-window export. The filter params (incl. the
  // previously-dead `det`) are only consulted when scope=current.
  const scope: ExportScope = sp.get('scope') === 'current' ? 'current' : 'all'
  const searchParams: Record<string, string | undefined> = {
    months: sp.get('months') ?? undefined,
    tab:    sp.get('tab')    ?? undefined,
    q:      sp.get('q')      ?? undefined,
    status: sp.get('status') ?? undefined,
    source: sp.get('source') ?? undefined,
    det:    sp.get('det')    ?? undefined,
    sup:    sp.get('sup')    ?? undefined,
  }

  const { rows, truncated } = await loadAllForExport({ searchParams, scope, origin: url.origin })

  // Cap PDF to 1000 rows to keep render time reasonable.
  const pdfRows = rows.slice(0, 1000)

  const generatedAt = new Date()
    .toISOString()
    .slice(0, 16)
    .replace('T', ' ')

  // Letterhead note: the active filter summary (current scope) + truncation flags.
  // `truncated` = a source hit the 5,000/type query cap (oldest cases dropped);
  // the 1000-row note = this PDF only renders the first 1000 of the loaded rows.
  const scopeNote = describeExportScope(scope, searchParams, rows)
  const capNote = truncated ? 'source data capped at 5,000 per type' : undefined
  const pdfRowNote = rows.length > 1000 ? 'first 1000 rows shown' : undefined
  const filterNote = [scopeNote, capNote, pdfRowNote].filter(Boolean).join(' — ') || undefined

  const buffer = await renderToBuffer(
    <DisciplineCasesPdf
      rows={pdfRows}
      generatedAt={generatedAt}
      filterNote={filterNote}
    />
  )

  const dateStr = todayPHT()
  const filename = `discipline-cases-${dateStr}.pdf`

  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type':        'application/pdf',
      'Content-Disposition': `inline; filename="${filename}"`,
      'Cache-Control':       'private, no-store',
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
    return pdfErrorResponse('/dashboard/admin/discipline-cases/export-pdf', err)
  }
}
