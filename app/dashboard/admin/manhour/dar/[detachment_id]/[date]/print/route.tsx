// app/dashboard/admin/manhour/dar/[detachment_id]/[date]/print/route.tsx
import { NextResponse } from 'next/server';
import { renderToBuffer } from '@react-pdf/renderer';
import { createClient } from '@/lib/supabase/server';
import { requireAdmin } from '@/lib/auth';
import { PdfMatrix, type PdfMatrixData } from '@/components/reports/dar/PdfMatrix';
import { PdfPhysicalSheet, type PdfPhysicalSheetData } from '@/components/reports/dar/PdfPhysicalSheet';
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { effectivePostsForDate, postBelongsOnShift } from '@/lib/dar/effective-posts'

export const runtime = 'nodejs';

async function handleGET(
  req: Request,
  { params }: { params: Promise<{ detachment_id: string; date: string }> }
) {
  await requireAdmin();
  const { detachment_id, date } = await params;
  const url = new URL(req.url);
  const sheet = url.searchParams.get('sheet');

  const supabase = await createClient();
  const { data: detachment } = await (supabase as any).from('detachments')
    .select('id, name, batch_id, clients!client_id(name)').eq('id', detachment_id).single();
  if (!detachment) {
    return new NextResponse('Detachment not found', { status: 404 });
  }
  // Payroll context for the PDF meta strip.
  const { data: batchRow } = detachment.batch_id
    ? await (supabase as any)
        .from('payroll_batches')
        .select('batch_number')
        .eq('id', detachment.batch_id)
        .maybeSingle()
    : { data: null };
  const { data: periodRow } = detachment.batch_id
    ? await (supabase as any)
        .from('payroll_periods')
        .select('period_code, start_date, end_date')
        .eq('batch_id', detachment.batch_id)
        .lte('start_date', date)
        .gte('end_date', date)
        .maybeSingle()
    : { data: null };
  // No is_active filter — a deactivated post must still print if it has a
  // dar_entries row on this date. See lib/dar/effective-posts.ts.
  const { data: postsRaw } = await (supabase as any).from('detachment_posts')
    .select('id, post_code, post_name, display_order, shift_filter, is_active, area_id, area:inspection_quadrants!area_id(name, sort_order, color)')
    .eq('detachment_id', detachment_id)
    .order('display_order');
  const { data: entries } = await (supabase as any).from('dar_entries')
    .select('id, post_id, shift, guard_id, status_code, time_in, time_out, post_name_at_submit')
    .eq('detachment_id', detachment_id).eq('work_date', date);
  // Active posts + any inactive post that filed on `date` (historical row).
  const effectivePostsRaw = effectivePostsForDate((postsRaw ?? []) as any[], (entries ?? []) as any[]);
  // Area-contiguous ordering (sort_order asc, ungrouped first, display_order
  // within an area) — matches the on-screen convention (summariseAreas).
  const posts = (effectivePostsRaw as any[]).slice().sort((a, b) => {
    const as = a.area?.sort_order ?? -Infinity;
    const bs = b.area?.sort_order ?? -Infinity;
    return as !== bs ? as - bs : a.display_order - b.display_order;
  });
  const guardIds = Array.from(new Set((entries ?? []).map((e: any) => e.guard_id).filter(Boolean)));
  const { data: guards } = guardIds.length
    ? await (supabase as any).from('employees').select('id, full_name').in('id', guardIds)
    : { data: [] };
  const guardName = (id: string | null) =>
    !id ? undefined : (guards as any[])?.find(g => g.id === id)?.full_name;

  if (sheet === 'physical') {
    // The physical sheet is a write-in form. A historical (deactivated) post
    // only offers the write-in line for a shift it actually filed on this
    // date — never a blank line that would invite starting a fresh entry
    // against a post that no longer exists operationally. Its CURRENT
    // shift_filter is never consulted for that decision (see
    // lib/dar/effective-posts.ts:postBelongsOnShift) — a post can be
    // reconfigured after the shift it actually filed under.
    const dsRows = (posts as any[])
      .filter((p) => postBelongsOnShift(p, 'DS', entries ?? []))
      .map((p) => {
        const e = ((entries ?? []) as any[]).find((x) => x.post_id === p.id && x.shift === 'DS');
        return {
          post_code: p.post_code, post_name: p.post_name,
          forecastGuard: guardName(e?.guard_id ?? null), forecastStatus: e?.status_code,
          area_name: p.area?.name ?? null, area_sort: p.area?.sort_order ?? null, area_color: p.area?.color ?? null,
          is_historical: p.is_active === false,
        };
      });
    const nsRows = (posts as any[])
      .filter((p) => postBelongsOnShift(p, 'NS', entries ?? []))
      .map((p) => {
        const e = ((entries ?? []) as any[]).find((x) => x.post_id === p.id && x.shift === 'NS');
        return {
          post_code: p.post_code, post_name: p.post_name,
          forecastGuard: guardName(e?.guard_id ?? null), forecastStatus: e?.status_code,
          area_name: p.area?.name ?? null, area_sort: p.area?.sort_order ?? null, area_color: p.area?.color ?? null,
          is_historical: p.is_active === false,
        };
      });
    const physData: PdfPhysicalSheetData = {
      detachmentName: detachment.name,
      workDate: date,
      dsRows,
      nsRows,
      batchNumber: batchRow?.batch_number ?? null,
      periodCode: periodRow?.period_code ?? null,
      cutoffStart: periodRow?.start_date ?? null,
      cutoffEnd: periodRow?.end_date ?? null,
      clientName: detachment.clients?.name ?? null,
    };
    const buffer = await renderToBuffer(<PdfPhysicalSheet data={physData} />);
    const filename = `DAR-${detachment.name.replace(/[^a-z0-9]+/gi, '-')}-${date}-physical.pdf`;
    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="${filename}"`,
        'Cache-Control': 'private, no-store',
      },
    });
  }

  const rows: PdfMatrixData['rows'] = (posts as any[]).map((p: any) => {
    const ds = (entries ?? []).find((e: any) => e.post_id === p.id && e.shift === 'DS');
    const ns = (entries ?? []).find((e: any) => e.post_id === p.id && e.shift === 'NS');
    const entry = ds ?? ns;
    const nameForRow = entry?.post_name_at_submit ?? p.post_name;
    return {
      post_name: nameForRow,
      ds: ds ? { guard: guardName(ds.guard_id), in: ds.time_in, out: ds.time_out, status: ds.status_code } : undefined,
      ns: ns ? { guard: guardName(ns.guard_id), in: ns.time_in, out: ns.time_out, status: ns.status_code } : undefined,
      area_name: p.area?.name ?? null,
      area_sort: p.area?.sort_order ?? null,
      area_color: p.area?.color ?? null,
      is_historical: p.is_active === false,
    };
  });

  const doc = <PdfMatrix data={{ detachmentName: detachment.name, workDate: date, rows }} />;

  const buffer = await renderToBuffer(doc);
  const filename = `DAR-${detachment.name.replace(/[^a-z0-9]+/gi, '-')}-${date}.pdf`;

  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${filename}"`,
      'Cache-Control': 'private, no-store',
    },
  });
}

/** PDF routes open in a new tab via plain <a> — an unhandled throw shows
 *  Next's raw 500. Catch everything except Next control-flow errors
 *  (redirect/notFound re-throw inside pdfErrorResponse). */
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/admin/manhour/dar/[detachment_id]/[date]/print', err)
  }
}
