// app/dashboard/reports/securityassistant/mcdonalds/store-shifts/pdf/route.tsx
// PDF export endpoint for the McDonald's Stores — Shift Count tab.
// Mirrors the manpower-deviation / biometrics export-pdf route pattern:
// nodejs runtime, gate first, renderToBuffer.

import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdmin } from '@/lib/auth'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { passesSectionView } from '@/lib/admin-rbac/require'
import { loadShiftRollup } from '@/lib/store-shifts/load-shift-rollup'
import { buildStoresPdfData } from '@/lib/store-shifts/pdf/build'
import { MCDO_CONFIG } from '@/lib/store-shifts/clients'
import { StoresSummaryPdf } from '@/lib/mcdo-stores/pdf/StoresSummaryPdf'
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { loadTerritorySelection } from '@/lib/sa-territories/pdf-selection'
import { parseStoreFilters } from '@/lib/store-shifts/store-filters'
import { asOfFromSearchParams } from '@/lib/store-shifts/date-range'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export const runtime = 'nodejs' // @react-pdf/renderer needs fs (fonts/logo)

async function handleGET(req: Request) {
  await requireSaOrAdmin() // same gate as the Stores tab page
  // ...and the page's section decision, before anything is loaded (as app/api/export/ci-stats does).
  const admin = await getAdminAccess()
  if (admin && !passesSectionView(admin, 'reports-sa')) return new NextResponse('Forbidden', { status: 403 })
  const supabase = await createClient()
  const searchParams = new URL(req.url).searchParams
  // ?asof= — the Dashboard's "IDOF authorization as of" date. getAll + the page's normalizer: a repeated key falls back
  // to today, like the page (invalid / future → today too).
  const asOf = asOfFromSearchParams(searchParams, getRequestTodayPHT())
  const roll = await loadShiftRollup(supabase, MCDO_CONFIG, { authAsOf: asOf.date })
  // Same filters the Store list applies client-side — the toolbar's Export
  // PDF link carries them in the query string so the PDF's store list/dq
  // match whatever the user is currently looking at.
  const filters = parseStoreFilters(searchParams)
  // ?view=territories: the Territories list's own filters and predicate pick the stores. A failed read throws, so the
  // PDF is never printed unfiltered.
  const selection = searchParams.get('view') === 'territories'
    ? await loadTerritorySelection(supabase, 'mcdo', roll, searchParams)
    : undefined
  const data = buildStoresPdfData(roll, MCDO_CONFIG, filters, selection)
  const generatedAt = formatPhtDateTime(new Date(), 'medium')
  const buffer = await renderToBuffer(<StoresSummaryPdf data={data} generatedAt={generatedAt} />)
  const filename = `mcdonalds-store-shifts-${roll.refDate}.pdf`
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
    return pdfErrorResponse('/dashboard/reports/securityassistant/mcdonalds/store-shifts/pdf', err)
  }
}
