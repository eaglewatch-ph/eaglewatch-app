// app/dashboard/admin/deployment/expiring-files/clinic-batch/pdf/route.tsx
//
// Clinic-batch worksheet PDF: ?month=YYYY-MM&types=... (types default to the
// medical pair). Due-that-month only — the overdue backlog gets a one-line
// pointer at the chase PDFs rather than being listed per month.
//
// Route handlers do NOT run the segment's layout, so the deployment view gate
// is re-applied here (mirrors the sibling chase-PDF routes).
import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { todayPHT } from '@/lib/datetime/pht'
import { parseDocTypesParam, docTypesScopeLabel, docTypesFileSuffix, DOC201_MEDICAL_KEYS } from '@/lib/doc201/expiry'
import { loadClinicBatch, countOverdueInScope, resolveTypeIds } from '@/lib/doc201/clinic-batch-load'
import { getDoc201Freshness } from '@/lib/doc201/read'
import { freshnessFor } from '@/lib/doc201/freshness'
import { basisLine } from '@/lib/doc201/freshness-labels'
import ClinicBatchPdf from '@/lib/doc201/pdf/ClinicBatchPdf'
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

// @react-pdf/renderer needs fs to read fonts/images — Edge runtime can't host it.
export const runtime = 'nodejs'
// Query-param driven (?month=, ?types=) — never statically cache across filters.
export const dynamic = 'force-dynamic'

/** Same shape the records tab validates and the calendar emits. */
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/

/** "August 2026" — noon-anchored date-only render (lint:tz idiom). */
function monthLabel(month: string): string {
  return new Date(`${month}-01T12:00:00Z`).toLocaleDateString('en-PH', {
    month: 'long', year: 'numeric', timeZone: 'UTC',
  })
}

async function handleGET(req: Request): Promise<Response> {
  await requireAdminSection('deployment')
  const sp = new URL(req.url).searchParams

  const month = sp.get('month') ?? ''
  if (!MONTH_RE.test(month)) {
    return new NextResponse('A valid ?month=YYYY-MM is required.', {
      status: 400, headers: { 'Content-Type': 'text/plain' },
    })
  }

  const supabase = await createClient()
  const typesFilter = parseDocTypesParam(sp.get('types'))
  const scopeKeys = typesFilter ?? DOC201_MEDICAL_KEYS
  const typeIds = await resolveTypeIds(supabase, typesFilter)
  const today = todayPHT()

  const [groups, overdue, freshness] = await Promise.all([
    loadClinicBatch(supabase, month, typeIds),
    countOverdueInScope(supabase, today, typeIds),
    getDoc201Freshness(supabase),
  ])

  const totalDocs = groups.reduce((n, g) => n + g.rows.length, 0)
  const totalGuards = groups.reduce((n, g) => n + g.guardCount, 0)
  const scopeLabel = docTypesScopeLabel(scopeKeys) ?? 'Medical documents'

  const data = {
    monthLabel: monthLabel(month),
    scopeLabel,
    generatedOn: formatPhtDateTime(new Date(), 'medium'),
    overdueNote: overdue > 0
      ? `${overdue.toLocaleString('en-PH')} ${scopeLabel.toLowerCase()} already overdue — print the chase-list PDFs for the backlog.`
      : null,
    // Scoped to the types this sheet actually lists (?types= may narrow past
    // the medical pair), so the printed provenance matches the printed rows.
    // A worksheet is carried to a clinic and worked off paper — it has to state
    // which import its expiry dates came from without the screen to check.
    basisNote: basisLine(freshnessFor(freshness, scopeKeys), freshness.newestData?.asOf ?? null),
    groups,
    totalGuards,
    totalDocs,
  }

  const buffer = await renderToBuffer(<ClinicBatchPdf data={data} />)
  const filename = `clinic-batch-${month}${docTypesFileSuffix(typesFilter)}.pdf`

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
 *  Next's raw 500. Catch everything except Next control-flow errors. */
export async function GET(req: Request) {
  try {
    return await handleGET(req)
  } catch (err) {
    return pdfErrorResponse('/dashboard/admin/deployment/expiring-files/clinic-batch/pdf', err)
  }
}
