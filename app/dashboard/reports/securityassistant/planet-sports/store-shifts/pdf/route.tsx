// app/dashboard/reports/securityassistant/planet-sports/store-shifts/pdf/route.tsx
// PDF export endpoint for the Planet Sports Stores — Shift Count tab.
// Mirrors the McDonald's sibling route (nodejs runtime, gate first,
// renderToBuffer) but builds PS's own brand×area / IDOF-basis data shape.

import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdmin } from '@/lib/auth'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { passesSectionView } from '@/lib/admin-rbac/require'
import { loadShiftRollup } from '@/lib/store-shifts/load-shift-rollup'
import { buildBrandMatrix } from '@/lib/store-shifts/brand-matrix'
import { buildPsStoresPdfData } from '@/lib/store-shifts/pdf/build-ps'
import { PsStoresSummaryPdf } from '@/lib/store-shifts/pdf/PsStoresSummaryPdf'
import { PS_CONFIG } from '@/lib/store-shifts/clients'
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { loadTerritorySelection } from '@/lib/sa-territories/pdf-selection'
import { parsePsStoreFilters } from '@/lib/store-shifts/ps-store-filters'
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
  const roll = await loadShiftRollup(supabase, PS_CONFIG, { authAsOf: asOf.date })
  // Brand × Area counts authorized posts — the as-of cohort's (stores open on that date, closed-since ones included).
  const matrix = buildBrandMatrix(roll.auth.stores, PS_CONFIG)
  // Same filters the Store list applies client-side — the toolbar's Export
  // PDF link carries them in the query string so the PDF's store list/dq
  // match whatever the user is currently looking at. The Brand×Area matrix
  // and man-hours/reliever tables are NOT filtered (whole-client aggregates
  // from a different pipeline) — see PsStoresPdfData.filterNote.
  const filters = parsePsStoreFilters(searchParams)
  // ?view=territories: the Territories list's own filters and predicate pick the stores. A failed read throws, so the
  // PDF is never printed unfiltered.
  const selection = searchParams.get('view') === 'territories'
    ? await loadTerritorySelection(supabase, 'planet_sports', roll, searchParams)
    : undefined
  const data = buildPsStoresPdfData(roll, matrix, PS_CONFIG, filters, selection)
  const generatedAt = formatPhtDateTime(new Date(), 'medium')
  const buffer = await renderToBuffer(<PsStoresSummaryPdf data={data} generatedAt={generatedAt} />)
  const filename = `planet-sports-store-shifts-${roll.refDate}.pdf`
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
    return pdfErrorResponse('/dashboard/reports/securityassistant/planet-sports/store-shifts/pdf', err)
  }
}
