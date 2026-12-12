// lib/biometrics/reconcile-dar-run.ts
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { reconcileDAR, planReconcileMerge, type ComputedRow, COUPLED_VIOLATION_TYPES } from './reconcile-dar'
import { prescribedHoursFor, type DarRow } from './violations/dar-coupled'
import { applyReconcileMerge } from './reconcile-dar-persist'
import type { DerivedEvent } from '@/lib/biometrics/types'

export type ReconcileResult =
  | { ran: false; reason: 'kill_switch' | 'batch_not_found' | 'not_biometric' | 'not_dar_enabled' | 'no_eligible_dar' }
  | { ran: true; inserted: number; updated: number; obsoleted: number }

async function fetchInChunks<T>(ids: string[], run: (chunk: string[]) => Promise<T[]>): Promise<T[]> {
  const out: T[] = []
  for (let i = 0; i < ids.length; i += 50) {
    out.push(...(await run(ids.slice(i, i + 50))))
  }
  return out
}

const MOUNTING_CUTOFF_MIN = 15

export async function reconcileDARForBatch(batchId: string): Promise<ReconcileResult> {
  if (process.env.BIOMETRIC_DAR_RECON_ENABLED !== 'true') return { ran: false, reason: 'kill_switch' }

  // Concurrency: there is intentionally no advisory lock here. The partial-unique index
  // `biometric_violations_natural_key_live` guarantees no duplicate LIVE rows can be created,
  // so concurrent runs cannot corrupt data — at worst the loser of a race gets a benign,
  // retryable unique-violation (the on-demand action surfaces it as { ok:false }; the import
  // hook swallows it). A true pg advisory lock can't span this JS-orchestrated multi-query
  // merge under Supabase connection pooling, and the realistic race (import-hook vs on-demand
  // re-run on the SAME batch) is near-impossible: a batch isn't actionable until import sets
  // status='ready'. If concurrent multi-operator use ever becomes real, add a claim-flag
  // (atomic UPDATE ... WHERE dar_reconciling_at IS NULL RETURNING) rather than a session lock.

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = createAdminClient() as any

  const { data: batch } = await supabase.from('biometric_import_batches')
    .select('id, detachment_id, period_start, period_end').eq('id', batchId).maybeSingle()
  if (!batch) return { ran: false, reason: 'batch_not_found' }

  const { data: det } = await supabase.from('detachments')
    .select('id, timekeeping_mode, is_dar_enabled, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, relief_travel_buffer_minutes')
    .eq('id', batch.detachment_id).maybeSingle()
  if (!det || det.timekeeping_mode !== 'biometrics') return { ran: false, reason: 'not_biometric' }
  if (!det.is_dar_enabled) return { ran: false, reason: 'not_dar_enabled' }

  // Eligible (Q1) DARs only: submitted OR amended, supervisor-signed, guard known.
  const { data: darRaw } = await supabase.from('dar_entries')
    .select('id, guard_id, work_date, shift, time_in, time_out, status_code, unmanned_reason, draft_or_submitted, signed_by_supervisor_id')
    .eq('detachment_id', batch.detachment_id)
    .gte('work_date', batch.period_start).lte('work_date', batch.period_end)
    .in('draft_or_submitted', ['submitted', 'amended'])
    .not('signed_by_supervisor_id', 'is', null)
    .not('guard_id', 'is', null)
  const dar: DarRow[] = (darRaw ?? []) as DarRow[]
  if (dar.length === 0) return { ran: false, reason: 'no_eligible_dar' }

  // Present-status set from dar_status_codes.
  const { data: codes } = await supabase.from('dar_status_codes').select('code').eq('counts_as_present', true)
  const darPresentStatusCodes = new Set<string>((codes ?? []).map((c: { code: string }) => c.code))

  // Relief coverage for those DAR entries.
  const darIds = dar.map((d) => d.id)
  const relief = darIds.length
    ? await fetchInChunks(darIds, async (chunk) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { data } = await (supabase as any).from('dar_relief_coverage')
          .select('dar_entry_id, relief_guard_id, relief_expected_at, relief_arrived_at, source_detachment_id')
          .in('dar_entry_id', chunk)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (data ?? []) as any[]
      })
    : []
  const darByEntryId = new Map(dar.map((d) => [d.id, { ...d, detachment_id: batch.detachment_id }]))

  // Latest roster snapshot <= period_end.
  const { data: snaps } = await supabase.from('detachment_roster_snapshots')
    .select('snapshot_date, equitable_n').eq('detachment_id', batch.detachment_id)
    .lte('snapshot_date', batch.period_end).order('snapshot_date', { ascending: false }).limit(1)

  // Scan-events for this batch -> DerivedEvent shape.
  const { data: evRows } = await supabase.from('biometric_scan_events')
    .select('guard_id, work_date, shift, event_type, in_at, out_at, cluster_size_in, cluster_size_out')
    .eq('import_batch_id', batchId)
  // Map guard_id -> guardCode via employees (events store guard_id; detectors key on guardCode).
  const guardIds = [...new Set((evRows ?? []).map((e: { guard_id: string }) => e.guard_id).filter(Boolean))] as string[]
  const emps: Array<{ id: string; guard_code: string }> = guardIds.length
    ? await fetchInChunks(guardIds, async (chunk) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { data } = await (supabase as any).from('employees').select('id, guard_code').in('id', chunk)
        return (data ?? []) as Array<{ id: string; guard_code: string }>
      })
    : []
  const codeById = new Map<string, string>(emps.map((e) => [e.id, e.guard_code]))
  const employeeIdByCode = new Map<string, string>(emps.map((e) => [e.guard_code, e.id]))
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const events: DerivedEvent[] = (evRows ?? []).map((e: Record<string, any>) => ({
    guardCode: codeById.get(e.guard_id) ?? '',
    workDate: e.work_date, shift: e.shift, eventType: e.event_type,
    inAt: e.in_at ? new Date(e.in_at) : null, outAt: e.out_at ? new Date(e.out_at) : null,
    clusterSizeIn: e.cluster_size_in ?? 0, clusterSizeOut: e.cluster_size_out ?? 0, sourceScanCsvRows: [],
  }))

  const computedRaw = reconcileDAR({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    events, dar, reliefCoverages: (relief ?? []) as any, darByEntryId, rosterSnapshots: (snaps ?? []) as any,
    employeeIdByCode, shiftTimes: det, prescribedHours: prescribedHoursFor(det),
    mountingCutoffMinutes: MOUNTING_CUTOFF_MIN, reliefThresholdMinutes: det.relief_travel_buffer_minutes ?? 60,
    darPresentStatusCodes, periodStart: batch.period_start, periodEnd: batch.period_end,
  })

  // DetectedViolation.guardCode -> guard_id for persistence.
  // Relief violations carry relief_guard_id (already an employee id) in guardCode — the ?? fallback handles them.
  const computedAll = computedRaw.map((v) => ({
    detachment_id: batch.detachment_id as string,
    guard_id: (employeeIdByCode.get(v.guardCode) ?? v.guardCode) as string,
    work_date: v.workDate, shift: v.shift as 'DS' | 'NS', violation_type: v.violationType,
    violation_data: v.violationData as Record<string, unknown>, source_event_id: null as string | null,
  }))
  const computed: ComputedRow[] = computedAll.filter((c) => c.guard_id.length > 0)

  // Existing LIVE rows for (detachment, period) — scoped to COUPLED types only so the
  // obsolete-sweep never auto-resolves DAR-blind rows inserted at import time.
  const { data: existing } = await supabase.from('biometric_violations')
    .select('id, detachment_id, guard_id, work_date, shift, violation_type, status')
    .eq('detachment_id', batch.detachment_id)
    .gte('work_date', batch.period_start).lte('work_date', batch.period_end)
    .in('violation_type', [...COUPLED_VIOLATION_TYPES])
    .neq('status', 'auto_resolved')

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const plan = planReconcileMerge({ computed, existingLive: (existing ?? []) as any })
  const res = await applyReconcileMerge(batchId, plan)

  // Period-scoped count so violation_count matches the period-scoped queue (I1: natural-key merge
  // preserves the original import_batch_id on update, so batch-scoped count underreports after a re-upload).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { count: liveCount } = await (supabase as any).from('biometric_violations')
    .select('id', { count: 'exact', head: true })
    .eq('detachment_id', batch.detachment_id)
    .gte('work_date', batch.period_start)
    .lte('work_date', batch.period_end)
    .neq('status', 'auto_resolved')
  await supabase.from('biometric_import_batches')
    .update({ dar_reconciled_at: new Date().toISOString(), violation_count: liveCount ?? 0 })
    .eq('id', batchId)

  // Due process: if this run produced any new/updated discrepancies, notify
  // the covering supervisor(s) that an audit awaits review (batched per
  // (detachment, period) = one notification per audit, not per violation).
  // Non-fatal — the reconcile already succeeded.
  if (res.inserted + res.updated > 0) {
    const { notifySupervisors } = await import('@/lib/notifications/supervisor-notify')
    notifySupervisors({
      allFailed: 'queue',
      type: 'crosscheck.audit_pending',
      priority: 'high',
      detachmentId: batch.detachment_id,
      title: `Crosscheck: discrepancies need your review`,
      body: `Period ${batch.period_start}–${batch.period_end}. Please review and justify before the response deadline.`,
      payload: { batch_id: batchId, period_start: batch.period_start, period_end: batch.period_end },
    }).catch((e: unknown) =>
      console.error('[crosscheck] supervisor notify failed (non-fatal):', e),
    )
  }

  return { ran: true, ...res }
}
