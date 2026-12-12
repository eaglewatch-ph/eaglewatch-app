// app/dashboard/admin/manhour/biometrics/[batch_id]/page.tsx
import { notFound } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import ReconcileQueue from './ReconcileQueue'
import { getRequestNow } from '@/lib/datetime/request-now'

export const metadata = { title: 'Biometrics Batch' }


export const dynamic = 'force-dynamic'

export default async function BiometricReconcilePage(
  { params, searchParams }: {
    params: Promise<{ batch_id: string }>
    searchParams?: Promise<{ violation?: string }>
  }
) {
  await requireAdmin()
  // Classification axis, computed ONCE here and threaded into ReconcileQueue.
  // resolveBioViolation / bulkAcknowledgeClean / publishViolations /
  // rerunReconciliation / createIASFromBioViolation all pair requireAdmin with
  // requireSectionEdit('manhour'). requireAdmin() above means every viewer is
  // an admin, so bare canEditSection is the right narrowing.
  const canEdit = canEditSection(await getAdminAccess(), 'manhour')
  const { batch_id } = await params
  const highlightViolationId = (await searchParams)?.violation ?? null
  const supabase = await createClient()

  const { data: batch } = await (supabase as any)
    .from('biometric_import_batches')
    .select(`
      id, period_start, period_end, status,
      row_count, dedup_event_count, violation_count, unmapped_count,
      detachment_id, dar_reconciled_at, detachments!detachment_id(name)
    `)
    .eq('id', batch_id)
    .maybeSingle()
  if (!batch) notFound()

  // Read the configurable SLA from app_settings (admin context; RLS allows admin reads).
  const { data: slaRow } = await (supabase as any)
    .from('app_settings')
    .select('value')
    .eq('key', 'crosscheck_supervisor_response_sla_hours')
    .maybeSingle()
  const slaHours: number = Number(slaRow?.value) || 72

  const [violations, unmapped, darAmendedResult, darRowsResult, bioEventsResult] = await Promise.all([
    // Period-scoped: reflects ALL live violations for this (detachment, period), not just this batch.
    // After a same-period re-upload the new batch's queue will show violations whose
    // import_batch_id is the prior batch — that's correct (I1 merge preserves the original batch owner).
    (supabase as any).from('biometric_violations')
      .select(`
        id, work_date, shift, violation_type, violation_data, status, ias_id,
        supervisor_response, supervisor_responded_at,
        guard_id, employees!guard_id(full_name, guard_code, position)
      `)
      .eq('detachment_id', batch.detachment_id)
      .gte('work_date', batch.period_start)
      .lte('work_date', batch.period_end)
      .neq('status', 'auto_resolved')
      .order('work_date', { ascending: false }),
    (supabase as any).from('biometric_unmapped_scans')
      .select('id, guard_code, scanned_at, scan_type, resolution_reason, resolution_status')
      .eq('import_batch_id', batch_id)
      .eq('resolution_status', 'pending'),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('dar_entries')
      .select('id', { count: 'exact', head: true })
      .eq('detachment_id', batch.detachment_id)
      .gte('work_date', batch.period_start)
      .lte('work_date', batch.period_end)
      .in('draft_or_submitted', ['submitted', 'amended'])
      .gt('updated_at', batch.dar_reconciled_at ?? '1970-01-01'),
    // Drilldown: intentionally loads ALL period DARs (incl. drafts/unsigned) for read-only drilldown
    // context — wider than the engine's eligibility filter. Don't narrow to submitted/signed here.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('dar_entries')
      .select('guard_id, work_date, shift, status_code, time_in, time_out, unmanned_reason, notes, photo_urls')
      .eq('detachment_id', batch.detachment_id)
      .gte('work_date', batch.period_start)
      .lte('work_date', batch.period_end),
    // Drilldown: biometric scan events for this batch
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('biometric_scan_events')
      .select('guard_id, work_date, shift, event_type, in_at, out_at, cluster_size_in, cluster_size_out')
      .eq('import_batch_id', batch_id),
  ])

  // The violations query above is period-scoped (detachment + [period_start, period_end]).
  // A deep-linked violation can legitimately fall just outside that window — its work_date
  // can predate the batch's period_start (e.g. a night-shift scan, or the oldest pending
  // violations the dashboard surfaces). When that happens the row isn't in the period set and
  // the ?violation= highlight would silently no-op. Supplement it so the target always renders.
  let violationRows = (violations.data ?? []) as any[]
  if (highlightViolationId && !violationRows.some((v) => v.id === highlightViolationId)) {
    const { data: targeted } = await (supabase as any).from('biometric_violations')
      .select(`
        id, work_date, shift, violation_type, violation_data, status, ias_id,
        supervisor_response, supervisor_responded_at,
        guard_id, employees!guard_id(full_name, guard_code, position)
      `)
      .eq('id', highlightViolationId)
      .eq('detachment_id', batch.detachment_id)   // safety: only ever render this batch's detachment
      .neq('status', 'auto_resolved')
      .maybeSingle()
    if (targeted) {
      // Merge and keep the table's work_date-desc order.
      violationRows = [...violationRows, targeted].sort((a, b) =>
        (b.work_date ?? '').localeCompare(a.work_date ?? ''))
    }
  }

  const isStale = batch.dar_reconciled_at != null && ((darAmendedResult.count ?? 0) > 0)

  // Build plain serializable lookup objects keyed `${guard_id}|${work_date}|${shift}`
  // (plain objects, NOT Maps — must be serializable for Server→Client boundary)
  const darByKey: Record<string, {
    status_code: string; time_in: string | null; time_out: string | null
    unmanned_reason: string | null; notes: string | null; photo_urls: string[]
  }> = {}
  for (const row of (darRowsResult.data ?? [])) {
    if (row.guard_id) {
      darByKey[`${row.guard_id}|${row.work_date}|${row.shift}`] = {
        status_code: row.status_code,
        time_in: row.time_in ?? null,
        time_out: row.time_out ?? null,
        unmanned_reason: row.unmanned_reason ?? null,
        notes: row.notes ?? null,
        photo_urls: row.photo_urls ?? [],
      }
    }
  }

  const bioByKey: Record<string, {
    event_type: string; in_at: string | null; out_at: string | null
    cluster_size_in: number; cluster_size_out: number
  }> = {}
  for (const row of (bioEventsResult.data ?? [])) {
    if (row.guard_id) {
      bioByKey[`${row.guard_id}|${row.work_date}|${row.shift}`] = {
        event_type: row.event_type,
        in_at: row.in_at ?? null,
        out_at: row.out_at ?? null,
        cluster_size_in: row.cluster_size_in ?? 0,
        cluster_size_out: row.cluster_size_out ?? 0,
      }
    }
  }

  return (
    <>
      <BreadcrumbName value={batch_id} label={batch.detachments?.name} />
      <ReconcileQueue
        batch={batch}
        violations={violationRows as any}
        unmapped={(unmapped.data ?? []) as any}
        isStale={isStale}
        darByKey={darByKey}
        bioByKey={bioByKey}
        slaHours={slaHours}
        reconciledAt={batch.dar_reconciled_at ?? null}
        highlightViolationId={highlightViolationId}
        canEdit={canEdit}
        nowMs={getRequestNow()}
      />
    </>
  )
}
