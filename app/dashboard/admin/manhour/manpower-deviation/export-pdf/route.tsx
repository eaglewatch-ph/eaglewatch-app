// app/dashboard/admin/deployment/manpower-deviation/export-pdf/route.tsx
// PDF export endpoint for manpower deviation data.
// Mirrors the biometrics export-pdf route pattern: nodejs runtime, admin guard,
// renderToBuffer.

import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { loadManhourDeviationData } from '@/app/dashboard/reports/securityassistant/_shared/manhour-deviation-loader'
import { ManhourDeviationPdf } from '@/lib/dashboard/export/pdf/ManhourDeviationPdf'
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { effectiveAuthHrs } from '@/lib/deviations/home-summary'
import { formatDatePHT, todayPHT } from '@/lib/datetime/pht'

export const runtime = 'nodejs'

// Hours print to one decimal (half-hour duty is common). toFixed rounds both signs alike, so −0.5 h never prints as 0.
function round(n: number): number {
  return Number(n.toFixed(1))
}

async function handleGET(req: Request) {
  await requireAdmin()

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  const url = new URL(req.url)
  const sp = url.searchParams

  const detFilter    = sp.get('det')         ?? undefined
  const periodStart  = sp.get('periodStart') ?? undefined
  const periodEnd    = sp.get('periodEnd')   ?? undefined

  const result = await loadManhourDeviationData({
    supabase,
    userId:            user?.id ?? '',
    isAdmin:           true,
    isSA:              false,
    clientName:        null,
    detFilter,
    periodStart,
    periodEnd,
    defaultPeriodMode: 'last30',
  })

  const rows = result.blocks.map((b) => {
    // Authorized = billed (permanent-only); temporary = the SEPARATE signed
    // augmentation / temporary-reduction figure. Deviation is judged against
    // permanent + temporary (owner decision 2026-09-24), so both are computed
    // from the unrounded effective figure, not from the rounded columns.
    const eff        = effectiveAuthHrs(b)
    const effective  = eff.ds + eff.ns
    const rawActual  = b.dsActualHrs + b.nsActualHrs
    const authorized = round(b.dsAuthHrs + b.nsAuthHrs)
    const temporary  = round((b.dsTempHrs ?? 0) + (b.nsTempHrs ?? 0))
    const actual     = round(rawActual)
    const deviation  = round(rawActual - effective)
    // No percentage over a zero requirement — rendered as "—", never 0%.
    const pct        = effective > 0 ? Math.round(((rawActual - effective) / effective) * 100) : null
    return {
      detachment: b.name,
      authorized,
      temporary,
      actual,
      deviation,
      pct,
      noRecord: round((b.dsGap?.noRecordHrs ?? 0) + (b.nsGap?.noRecordHrs ?? 0)),
      short:    round((b.dsGap?.shortHrs ?? 0) + (b.nsGap?.shortHrs ?? 0)),
      extra:    round((b.dsGap?.extraHrs ?? 0) + (b.nsGap?.extraHrs ?? 0)),
      drift: b.driftStatus === 'drift',
    }
  })

  const generatedAt = new Date()
    .toISOString()
    .slice(0, 16)
    .replace('T', ' ')

  const periodNote =
    result.periodStart && result.periodEnd
      ? `${result.periodStart} – ${result.periodEnd}`
      : undefined

  const stillOpen = result.shiftsStillOpen
  const countedThroughNote =
    result.countedThrough && (result.countedThrough !== result.periodEnd || stillOpen > 0)
      ? formatDatePHT(result.countedThrough) +
        (stillOpen > 0
          ? `. Last night's shift at ${stillOpen} ${stillOpen === 1 ? 'store' : 'stores'} is not counted yet: it is added 2 hours after the shift ends.`
          : '')
      : undefined

  const buffer = await renderToBuffer(
    <ManhourDeviationPdf
      rows={rows}
      generatedAt={generatedAt}
      periodNote={periodNote}
      countedThroughNote={countedThroughNote}
      nothingCounted={result.countedThrough === null}
    />
  )

  const dateStr = todayPHT()
  const filename = `manpower-deviation-${dateStr}.pdf`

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
    return pdfErrorResponse('/dashboard/admin/manhour/manpower-deviation/export-pdf', err)
  }
}
