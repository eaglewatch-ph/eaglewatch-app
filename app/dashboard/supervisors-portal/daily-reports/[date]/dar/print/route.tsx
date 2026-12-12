// app/dashboard/supervisors-portal/daily-reports/[date]/dar/print/route.tsx
//
// Supervisor-accessible printable DAR sheet. Gated via
// requireSupervisorCoverageOrAdmin so covering supervisors can print on their
// coverage day.
//
// Query params:
//   - det=<uuid>          single detachment (default forecast PDF)
//   - dets=<uuid,uuid,…>  multi-detachment combined PDF (one detachment per
//                         page set, used by SO-type supervisors)
//   - sheet=physical      switch to the physical sign-in sheet variant
//                         (2 pages per detachment: DS + NS, with write-in
//                         Time In / Sign In / Time Out / Sign Out / Notes)

import { NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { createClient } from '@/lib/supabase/server'
import { requireSupervisorCoverageOrAdmin } from '@/lib/dar-scope'
import { PdfMatrix, PdfMatrixMulti, type PdfMatrixData } from '@/components/reports/dar/PdfMatrix'
import {
  PdfPhysicalSheet, PdfPhysicalSheetMulti, type PdfPhysicalSheetData,
} from '@/components/reports/dar/PdfPhysicalSheet'
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { effectivePostsForDate, postBelongsOnShift } from '@/lib/dar/effective-posts'
import { UUID_RE } from '@/lib/uuid'

export const runtime = 'nodejs'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadDetachmentForPdf(supabase: any, detachmentId: string, date: string): Promise<{
  matrix: PdfMatrixData
  physical: PdfPhysicalSheetData
} | null> {
  const { data: detachment } = await supabase
    .from('detachments')
    .select('id, name, batch_id, clients!client_id(name)')
    .eq('id', detachmentId)
    .maybeSingle()
  if (!detachment) return null

  const [{ data: postsRaw }, { data: entries }, { data: batchRow }, { data: periodRow }] = await Promise.all([
    // No is_active filter — a deactivated post must still print if it has a
    // dar_entries row on this date. See lib/dar/effective-posts.ts.
    supabase.from('detachment_posts')
      .select('id, post_code, post_name, display_order, shift_filter, days_active, is_active, area_id, area:inspection_quadrants!area_id(name, sort_order, color)')
      .eq('detachment_id', detachmentId)
      .order('display_order'),
    supabase.from('dar_entries')
      .select('id, post_id, shift, guard_id, status_code, time_in, time_out, post_name_at_submit')
      .eq('detachment_id', detachmentId).eq('work_date', date),
    detachment.batch_id
      ? supabase.from('payroll_batches').select('batch_number').eq('id', detachment.batch_id).maybeSingle()
      : Promise.resolve({ data: null }),
    detachment.batch_id
      ? supabase.from('payroll_periods')
          .select('period_code, start_date, end_date')
          .eq('batch_id', detachment.batch_id)
          .lte('start_date', date).gte('end_date', date)
          .maybeSingle()
      : Promise.resolve({ data: null }),
  ])

  // Active posts + any inactive post that filed on `date` (historical row).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const effectivePostsRaw = effectivePostsForDate((postsRaw ?? []) as any[], (entries ?? []) as any[])

  // Area-contiguous ordering (sort_order asc, ungrouped first, display_order
  // within an area) — matches the on-screen convention (summariseAreas).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const posts = (effectivePostsRaw as any[]).slice().sort((a, b) => {
    const as = a.area?.sort_order ?? -Infinity
    const bs = b.area?.sort_order ?? -Infinity
    return as !== bs ? as - bs : a.display_order - b.display_order
  })

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const guardIds: string[] = Array.from(new Set(((entries ?? []) as any[])
    .map((e) => e.guard_id as string | null).filter(Boolean) as string[]))
  const { data: guards } = guardIds.length
    ? await supabase.from('employees').select('id, full_name').in('id', guardIds)
    : { data: [] }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const guardName = (id: string | null) =>
    !id ? undefined : ((guards ?? []) as any[]).find((g) => g.id === id)?.full_name

  const detachmentName = detachment.name as string
  const clientName = detachment.clients?.name ?? undefined
  const batchNumber = batchRow?.batch_number ?? null
  const periodCode = periodRow?.period_code ?? null
  const cutoffStart = periodRow?.start_date ?? null
  const cutoffEnd = periodRow?.end_date ?? null

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const matrixRows: PdfMatrixData['rows'] = (posts as any[]).map((p) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ds = ((entries ?? []) as any[]).find((e) => e.post_id === p.id && e.shift === 'DS')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ns = ((entries ?? []) as any[]).find((e) => e.post_id === p.id && e.shift === 'NS')
    const entry = ds ?? ns
    return {
      post_name: entry?.post_name_at_submit ?? p.post_name,
      ds: ds ? { guard: guardName(ds.guard_id), in: ds.time_in, out: ds.time_out, status: ds.status_code } : undefined,
      ns: ns ? { guard: guardName(ns.guard_id), in: ns.time_in, out: ns.time_out, status: ns.status_code } : undefined,
      area_name: p.area?.name ?? null,
      area_sort: p.area?.sort_order ?? null,
      area_color: p.area?.color ?? null,
      is_historical: p.is_active === false,
    }
  })

  // The physical sheet is a write-in form. A historical (deactivated) post
  // only offers the write-in line for a shift it actually filed on this
  // date — never a blank line that would invite starting a fresh entry
  // against a post that no longer exists operationally. Its CURRENT
  // shift_filter is never consulted for that decision (see
  // lib/dar/effective-posts.ts:postBelongsOnShift) — a post can be
  // reconfigured after the shift it actually filed under.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dsRows = (posts as any[])
    .filter((p) => postBelongsOnShift(p, 'DS', entries ?? []))
    .map((p) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const e = ((entries ?? []) as any[]).find((x) => x.post_id === p.id && x.shift === 'DS')
    return {
      post_code: p.post_code, post_name: p.post_name,
      forecastGuard: guardName(e?.guard_id ?? null),
      forecastStatus: e?.status_code,
      area_name: p.area?.name ?? null,
      area_sort: p.area?.sort_order ?? null,
      area_color: p.area?.color ?? null,
      is_historical: p.is_active === false,
    }
  })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const nsRows = (posts as any[])
    .filter((p) => postBelongsOnShift(p, 'NS', entries ?? []))
    .map((p) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const e = ((entries ?? []) as any[]).find((x) => x.post_id === p.id && x.shift === 'NS')
    return {
      post_code: p.post_code, post_name: p.post_name,
      forecastGuard: guardName(e?.guard_id ?? null),
      forecastStatus: e?.status_code,
      area_name: p.area?.name ?? null,
      area_sort: p.area?.sort_order ?? null,
      area_color: p.area?.color ?? null,
      is_historical: p.is_active === false,
    }
  })

  return {
    matrix: {
      detachmentName, workDate: date, rows: matrixRows,
      batchNumber, periodCode, cutoffStart, cutoffEnd, clientName,
    },
    physical: {
      detachmentName, workDate: date, dsRows, nsRows,
      batchNumber, periodCode, cutoffStart, cutoffEnd, clientName,
    },
  }
}

async function handleGET(
  req: Request,
  { params }: { params: Promise<{ date: string }> },
) {
  const { date } = await params
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return new NextResponse('Invalid date', { status: 400 })
  }

  const url = new URL(req.url)
  const sheet = url.searchParams.get('sheet')
  const detsParam = url.searchParams.get('dets')
  const singleDet = url.searchParams.get('det')

  // Build the list of detachment IDs to render.
  let detachmentIds: string[] = []
  if (detsParam) {
    detachmentIds = detsParam.split(',').map((s) => s.trim()).filter((s) => UUID_RE.test(s))
  } else if (singleDet && UUID_RE.test(singleDet)) {
    detachmentIds = [singleDet]
  }
  if (detachmentIds.length === 0) {
    return new NextResponse('Missing det or dets param', { status: 400 })
  }
  if (detachmentIds.length > 10) {
    return new NextResponse('Too many detachments — cap is 10 per PDF', { status: 400 })
  }

  // Gate each detachment via dar-scope (admin sails through, supervisor must
  // be primary OR covering on the work_date).
  await Promise.all(detachmentIds.map((id) => requireSupervisorCoverageOrAdmin(id, date)))

  const supabase = await createClient()
  const loaded = await Promise.all(
    detachmentIds.map((id) => loadDetachmentForPdf(supabase, id, date)),
  )
  const usable = loaded.filter((x): x is NonNullable<typeof x> => x !== null)
  if (usable.length === 0) {
    return new NextResponse('No detachments found', { status: 404 })
  }

  const isMulti = usable.length > 1

  if (sheet === 'physical') {
    const items = usable.map((u) => u.physical)
    const doc = isMulti
      ? <PdfPhysicalSheetMulti items={items} />
      : <PdfPhysicalSheet data={items[0]} />
    const buffer = await renderToBuffer(doc)
    const filename = isMulti
      ? `DAR-${date}-${usable.length}-detachments-physical.pdf`
      : `DAR-${usable[0].physical.detachmentName.replace(/[^a-z0-9]+/gi, '-')}-${date}-physical.pdf`
    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="${filename}"`,
        'Cache-Control': 'private, no-store',
      },
    })
  }

  // Default: forecast matrix
  const items = usable.map((u) => u.matrix)
  const doc = isMulti
    ? <PdfMatrixMulti items={items} />
    : <PdfMatrix data={items[0]} />
  const buffer = await renderToBuffer(doc)
  const filename = isMulti
    ? `DAR-${date}-${usable.length}-detachments.pdf`
    : `DAR-${usable[0].matrix.detachmentName.replace(/[^a-z0-9]+/gi, '-')}-${date}.pdf`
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
    return pdfErrorResponse('/dashboard/supervisors-portal/daily-reports/[date]/dar/print', err)
  }
}
