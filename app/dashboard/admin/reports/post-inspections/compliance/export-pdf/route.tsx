// app/dashboard/admin/reports/post-inspections/compliance/export-pdf/route.tsx
// PR8 — streams the compliance report PDF (variant=client|internal).
// Mirrors the manpower-deviation / promotion-order export routes: nodejs
// runtime, gate FIRST, renderToBuffer, inline Content-Disposition.

import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { getRequestNow } from '@/lib/datetime/request-now'
import { loadReportData } from '@/lib/post-inspections/load-report'
import { buildReportModel } from '@/lib/post-inspections/report'
import { PostInspectionsReportPdf } from '@/lib/dashboard/export/pdf/PostInspectionsReportPdf'
import type { InspectionShift } from '@/lib/post-inspections/types'
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { UUID_RE } from '@/lib/uuid'

export const runtime = 'nodejs' // @react-pdf/renderer reads fonts/logo off disk

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
/** Explicit guard, never a silent truncation: seeded periods are 15 days and
 *  the matrix stays legible to ~2 months; beyond that we refuse loudly. */
const MAX_RANGE_DAYS = 62

async function handleGET(req: Request) {
  // Same axis as the page gate (layout.tsx → requireAdminSection
  // 'post-inspections'), but a route handler must answer 403 — requireAdminSection
  // redirects, which would open a blank tab pointing at /dashboard.
  const access = await getAdminAccess()
  if (!canViewSection(access, 'post-inspections')) {
    return new NextResponse('Forbidden', { status: 403 })
  }

  const sp = new URL(req.url).searchParams
  const detachment = sp.get('detachment') ?? ''
  const from = sp.get('from') ?? ''
  const to = sp.get('to') ?? ''
  const variant = sp.get('variant')
  if (
    !UUID_RE.test(detachment) || !DATE_RE.test(from) || !DATE_RE.test(to) || from > to
    || (variant !== 'client' && variant !== 'internal')
  ) {
    return new NextResponse('Bad request', { status: 400 })
  }
  const rangeDays = (Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000 + 1
  // DATE_RE is a shape check only, so a well-formed-but-nonexistent date
  // (e.g. 2026-13-45) parses to NaN — reject it as a 400 rather than letting a
  // NaN slip past the range guard into the RPC and surface as a 500.
  if (!Number.isFinite(rangeDays)) {
    return new NextResponse('Bad request', { status: 400 })
  }
  if (rangeDays > MAX_RANGE_DAYS) {
    return new NextResponse(`Range too long — max ${MAX_RANGE_DAYS} days per report`, { status: 400 })
  }
  // Filters are internal-only; the Client Report always covers the full period.
  const rawShift = sp.get('shift')
  const shift: InspectionShift | null =
    variant === 'internal' && (rawShift === 'DS' || rawShift === 'NS') ? rawShift : null
  const supervisor = variant === 'internal' ? (sp.get('supervisor') || null) : null

  const data = await loadReportData(detachment, from, to)
  if (!data) return new NextResponse('Not found', { status: 404 })

  // One clock reading: decides which shifts have ended (due) and stamps the PDF.
  const nowMs = getRequestNow()
  const model = buildReportModel({ variant, data, from, to, nowMs, shift, supervisor })
  const generatedAt = formatPhtDateTime(new Date(nowMs), 'medium')
  const buffer = await renderToBuffer(<PostInspectionsReportPdf model={model} generatedAt={generatedAt} />)
  const safeName = data.detachment.name.replace(/[\\/]/g, '-')
  const filename = `Post Inspection Compliance - ${safeName} - ${from}..${to}${variant === 'internal' ? ' - Internal' : ''}.pdf`
  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${filename.replace(/"/g, '')}"`,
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
    return pdfErrorResponse('/dashboard/admin/reports/post-inspections/compliance/export-pdf', err)
  }
}
