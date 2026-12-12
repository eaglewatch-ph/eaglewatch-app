// app/dashboard/admin/manhour/biometrics/upload/actions.ts
'use server'

import { revalidatePath } from 'next/cache'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { checkCrossChexUpload, crossChexReadErrorText, parseCrossChexCsvBytes, parseCrossChexXlsx } from '@/lib/biometrics/import-csv'
import { clusterScans } from '@/lib/biometrics/dedup-scans'
import { deriveEvents } from '@/lib/biometrics/scan-events'
import { MAX_CSV_ROWS } from '@/lib/biometrics/types'
import { detectExcessiveIO, detectSuccessiveDO, detectWorkdayPattern } from '@/lib/biometrics/violations'
import { planReconcileMerge, type ComputedRow, BLIND_VIOLATION_TYPES } from '@/lib/biometrics/reconcile-dar'
import { applyReconcileMerge } from '@/lib/biometrics/reconcile-dar-persist'

type Result =
  | { ok: true; batchId: string }
  | { ok: false; error: string }

export async function importBiometricExport(fd: FormData): Promise<Result> {
  // requireAdmin() is the role-check; requireSectionEdit is the CLASSIFICATION
  // axis on top of it. Neither is sufficient alone — requireSectionEdit returns
  // { ok: true } for every non-admin, and requireAdmin() admits an admin whose
  // classification is read-only here. Key is 'manhour' — the only caller sits
  // under /dashboard/admin/manhour/biometrics/upload.
  await requireAdmin()
  const gate = await requireSectionEdit('manhour')
  if (!gate.ok) return { ok: false, error: gate.error }
  const supabase = await createClient()
  const admin = createAdminClient()

  const detachmentId = String(fd.get('detachment_id') ?? '')
  const periodStart = String(fd.get('period_start') ?? '')
  const periodEnd = String(fd.get('period_end') ?? '')
  const file = fd.get('file') as File | null

  if (!detachmentId || !periodStart || !periodEnd || !file) {
    return { ok: false, error: 'All fields are required.' }
  }
  if (periodEnd < periodStart) {
    return { ok: false, error: 'period_end must be on or after period_start.' }
  }
  // Refuse a legacy .xls (and any oversized file) from its name and size alone, before a byte is read or parsed.
  const upload = checkCrossChexUpload(file.name, file.size)
  if (!upload.ok) return { ok: false, error: upload.error }

  // Fetch detachment shift times for disambiguation.
  const { data: det, error: detErr } = await (supabase as any)
    .from('detachments')
    .select('id, name, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, md_bdo_pattern, timekeeping_mode')
    .eq('id', detachmentId)
    .maybeSingle()
  if (detErr || !det) return { ok: false, error: 'Detachment not found.' }
  if (det.timekeeping_mode !== 'biometrics') {
    return { ok: false, error: `Detachment ${det.name} is not configured for biometrics timekeeping.` }
  }

  // Parse — route by extension. CSV goes through papaparse; .xlsx goes through
  // the bounded workbook reader (never SheetJS). Both flow into the same
  // parseCrossChexRows core.
  const lowerName = file.name.toLowerCase()
  let parsed: ReturnType<typeof parseCrossChexCsvBytes>
  try {
    parsed = upload.format === 'xlsx'
      ? parseCrossChexXlsx(await file.arrayBuffer())
      : parseCrossChexCsvBytes(await file.arrayBuffer())
  } catch (e) {
    // The reader's refusals are fixed, actionable sentences; anything else gets a fixed one too (no exception text).
    return { ok: false, error: crossChexReadErrorText(e) }
  }
  if (parsed.scans.length > MAX_CSV_ROWS) {
    return { ok: false, error: `File has ${parsed.scans.length} rows; max ${MAX_CSV_ROWS}. Split by week and re-upload.` }
  }
  if (parsed.scans.length === 0) {
    return { ok: false, error: `No valid rows parsed. ${parsed.errors.length} parse errors.` }
  }

  // Create batch row (status='ingesting').
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }

  const { data: batch, error: batchErr } = await (supabase as any)
    .from('biometric_import_batches')
    .insert({
      detachment_id: detachmentId,
      uploaded_by: user.id,
      period_start: periodStart,
      period_end: periodEnd,
      file_path: '',                          // placeholder, set after upload
      original_filename: file.name,
      row_count: parsed.scans.length,
      status: 'ingesting',
    })
    .select('id')
    .single()
  if (batchErr || !batch) return { ok: false, error: `Failed to create batch row: ${batchErr?.message}` }

  // Upload file to storage.
  const path = `${detachmentId}/${batch.id}/${file.name}`
  const { error: uploadErr } = await admin.storage.from('biometric-csv').upload(path, file, {
    contentType:
      file.type ||
      (lowerName.endsWith('.xlsx')
        ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        : 'text/csv'),
    upsert: false,
  })
  if (uploadErr) {
    await (supabase as any).from('biometric_import_batches').update({ status: 'failed', failure_reason: `storage: ${uploadErr.message}` }).eq('id', batch.id)
    return { ok: false, error: `Failed to upload file: ${uploadErr.message}` }
  }
  await (supabase as any).from('biometric_import_batches').update({ file_path: `biometric-csv/${path}` }).eq('id', batch.id)

  // Bulk-insert raw scans.
  const scanRows = parsed.scans.map(s => ({
    import_batch_id: batch.id,
    detachment_id: detachmentId,
    guard_code: s.guardCode,
    device_no: s.deviceNo,
    scan_type: s.reportedType,
    scanned_at: s.scannedAt.toISOString(),
    csv_row_index: s.csvRowIndex,
  }))
  // Insert in chunks of 1000 to avoid PostgREST URL/body limits.
  for (let i = 0; i < scanRows.length; i += 1000) {
    const chunk = scanRows.slice(i, i + 1000)
    const { error: insErr } = await (supabase as any).from('biometric_scans').insert(chunk)
    if (insErr) {
      await (supabase as any).from('biometric_import_batches').update({ status: 'failed', failure_reason: `scan insert: ${insErr.message}` }).eq('id', batch.id)
      return { ok: false, error: `Failed to insert scans: ${insErr.message}` }
    }
  }

  // Fetch inserted scan IDs so we can map CSV row indices → biometric_scans.id
  // (the table column source_scan_ids is bigint[] referencing biometric_scans.id;
  // we also need this lookup for biometric_unmapped_scans.scan_id FK resolution).
  // Paginate via .range() because PostgREST caps a single SELECT at 1000 rows,
  // which would silently truncate the map for any batch above 1k scans.
  const scanIdByCsvRow = new Map<number, number>()
  const FETCH_CHUNK = 1000
  for (let from = 0; from < parsed.scans.length; from += FETCH_CHUNK) {
    const { data: chunk, error: fetchErr } = await (supabase as any)
      .from('biometric_scans')
      .select('id, csv_row_index')
      .eq('import_batch_id', batch.id)
      .order('csv_row_index')
      .range(from, from + FETCH_CHUNK - 1)
    if (fetchErr) {
      await (supabase as any)
        .from('biometric_import_batches')
        .update({ status: 'failed', failure_reason: `scan fetch: ${fetchErr.message}` })
        .eq('id', batch.id)
      return { ok: false, error: `Failed to fetch inserted scans: ${fetchErr.message}` }
    }
    for (const s of chunk ?? []) scanIdByCsvRow.set(s.csv_row_index, s.id)
    if (!chunk || chunk.length < FETCH_CHUNK) break
  }

  // Dedup + derive events.
  const clusters = clusterScans(parsed.scans)
  const events = deriveEvents(clusters, {
    dutyDsStart: det.duty_ds_start,
    dutyDsEnd: det.duty_ds_end,
    dutyNsStart: det.duty_ns_start,
    dutyNsEnd: det.duty_ns_end,
  })

  // Resolve guard codes → employee IDs.
  //   Step 1: match by employees.guard_code (the canonical current code)
  //   Step 2: for codes still unresolved, match by previous_guard_codes — this
  //           catches reapplied guards whose biometric ID badge still has
  //           their prior employment code printed on it.
  const uniqueCodes = [...new Set(events.map(e => e.guardCode))]
  const employeeIdByCode = new Map<string, string>()
  const unmappedCodes = new Set<string>()
  for (let i = 0; i < uniqueCodes.length; i += 100) {
    const chunk = uniqueCodes.slice(i, i + 100)
    const { data: emps } = await (supabase as any)
      .from('employees')
      .select('id, guard_code')
      .in('guard_code', chunk)
    for (const e of emps ?? []) employeeIdByCode.set(e.guard_code, e.id)
  }
  const stillUnresolved = uniqueCodes.filter(c => !employeeIdByCode.has(c))
  for (let i = 0; i < stillUnresolved.length; i += 100) {
    const chunk = stillUnresolved.slice(i, i + 100)
    // employees.previous_guard_codes @> ARRAY[c] for ANY c in chunk
    const { data: emps } = await (supabase as any)
      .from('employees')
      .select('id, previous_guard_codes')
      .overlaps('previous_guard_codes', chunk)
    for (const e of emps ?? []) {
      for (const c of e.previous_guard_codes ?? []) {
        if (chunk.includes(c) && !employeeIdByCode.has(c)) {
          employeeIdByCode.set(c, e.id)
        }
      }
    }
  }
  for (const code of uniqueCodes) if (!employeeIdByCode.has(code)) unmappedCodes.add(code)

  // Insert events for resolvable guards (paired / orphan_in / orphan_out only;
  // ambiguous events get routed to biometric_unmapped_scans below).
  const eventRows = events
    .filter(e => e.eventType !== 'ambiguous' && employeeIdByCode.has(e.guardCode))
    .map(e => ({
      import_batch_id: batch.id,
      detachment_id: detachmentId,
      guard_id: employeeIdByCode.get(e.guardCode),
      work_date: e.workDate,
      shift: e.shift,
      event_type: e.eventType,
      in_at: e.inAt?.toISOString() ?? null,
      out_at: e.outAt?.toISOString() ?? null,
      cluster_size_in: e.clusterSizeIn,
      cluster_size_out: e.clusterSizeOut,
      source_scan_ids: e.sourceScanCsvRows
        .map(idx => scanIdByCsvRow.get(idx))
        .filter((v): v is number => v !== undefined),
    }))
  for (let i = 0; i < eventRows.length; i += 500) {
    const chunk = eventRows.slice(i, i + 500)
    const { error: evErr } = await (supabase as any).from('biometric_scan_events').insert(chunk)
    if (evErr) {
      await (supabase as any).from('biometric_import_batches').update({ status: 'failed', failure_reason: `event insert: ${evErr.message}` }).eq('id', batch.id)
      return { ok: false, error: `Failed to insert events: ${evErr.message}` }
    }
  }

  // Insert unmapped rows (one per scan from an unmapped guard_code).
  // biometric_unmapped_scans.scan_id is NOT NULL — backfill scan_id from the
  // hoisted scanIdByCsvRow map (built once after the scan-insert above).
  if (unmappedCodes.size > 0) {
    const enriched = parsed.scans
      .filter(s => unmappedCodes.has(s.guardCode))
      .map(s => ({
        import_batch_id: batch.id,
        scan_id: scanIdByCsvRow.get(s.csvRowIndex)!,
        guard_code: s.guardCode,
        scanned_at: s.scannedAt.toISOString(),
        scan_type: s.reportedType,
        resolution_reason: 'no_employee_match',
      }))
    if (enriched.length > 0) {
      const { error: unmappedErr } = await (supabase as any)
        .from('biometric_unmapped_scans')
        .insert(enriched)
      if (unmappedErr) {
        await (supabase as any)
          .from('biometric_import_batches')
          .update({ status: 'failed', failure_reason: `unmapped insert: ${unmappedErr.message}` })
          .eq('id', batch.id)
        return { ok: false, error: `Failed to insert unmapped scans: ${unmappedErr.message}` }
      }
    }
  }

  // Also flag ambiguous events as unmapped scans (resolution_reason='ambiguous_shift').
  // For ambiguous events, scan_id picks the first source scan.
  const ambiguousEvents = events.filter(e => e.eventType === 'ambiguous' && employeeIdByCode.has(e.guardCode))
  if (ambiguousEvents.length > 0) {
    const ambRows = ambiguousEvents.map(e => ({
      import_batch_id: batch.id,
      scan_id: scanIdByCsvRow.get(e.sourceScanCsvRows[0])!,
      guard_code: e.guardCode,
      scanned_at: (e.inAt ?? e.outAt ?? new Date()).toISOString(),
      scan_type: 'IN' as const,
      resolution_reason: 'ambiguous_shift' as const,
    }))
    const { error: ambErr } = await (supabase as any)
      .from('biometric_unmapped_scans')
      .insert(ambRows)
    if (ambErr) {
      await (supabase as any)
        .from('biometric_import_batches')
        .update({ status: 'failed', failure_reason: `ambiguous unmapped insert: ${ambErr.message}` })
        .eq('id', batch.id)
      return { ok: false, error: `Failed to insert ambiguous unmapped scans: ${ambErr.message}` }
    }
  }

  // Run DAR-blind violation detection now (DAR-coupled detection runs in Group 5).
  // Use the idempotent merge (same as coupled path) so re-uploads don't collide with the
  // live natural-key index. Scoped to BLIND types so it never touches coupled rows.
  const blindViolations = [
    ...detectExcessiveIO(events),
    ...detectSuccessiveDO(events, { mdBdoPattern: det.md_bdo_pattern, periodStart, periodEnd }),
    ...detectWorkdayPattern(events, { mdBdoPattern: det.md_bdo_pattern, periodStart, periodEnd }),
  ]
  const blindComputed: ComputedRow[] = blindViolations
    .filter(v => employeeIdByCode.has(v.guardCode))
    .map(v => ({
      detachment_id: detachmentId,
      guard_id: employeeIdByCode.get(v.guardCode)!,
      work_date: v.workDate,
      shift: v.shift as 'DS' | 'NS',
      violation_type: v.violationType,
      violation_data: v.violationData as Record<string, unknown>,
      source_event_id: null,
    }))
  const { data: blindExisting } = await (supabase as any)
    .from('biometric_violations')
    .select('id, detachment_id, guard_id, work_date, shift, violation_type, status')
    .eq('detachment_id', detachmentId)
    .gte('work_date', periodStart)
    .lte('work_date', periodEnd)
    .in('violation_type', [...BLIND_VIOLATION_TYPES])
    .neq('status', 'auto_resolved')
  const blindPlan = planReconcileMerge({ computed: blindComputed, existingLive: (blindExisting ?? []) as any })
  try {
    await applyReconcileMerge(batch.id, blindPlan)
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    await (supabase as any)
      .from('biometric_import_batches')
      .update({ status: 'failed', failure_reason: `violation merge: ${msg}` })
      .eq('id', batch.id)
    return { ok: false, error: `Failed to merge violations: ${msg}` }
  }

  // Crosscheck (DAR-coupled) — gated by the global kill-switch + per-detachment auto-scoping.
  // Failures here must not fail the import; the batch still lands and an on-demand re-run is available.
  try {
    const { reconcileDARForBatch } = await import('@/lib/biometrics/reconcile-dar-run')
    await reconcileDARForBatch(batch.id)
  } catch (e) {
    console.error('[crosscheck] import-time reconcile failed (batch still ingested):', e)
  }

  // Recompute live violation count — period-scoped to match the reconcile queue (I1: natural-key
  // merge preserves the original import_batch_id on update, so batch-scoped count would underreport
  // violations whose owner is a prior batch for the same period).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { count: liveViolationCount } = await (supabase as any).from('biometric_violations')
    .select('id', { count: 'exact', head: true })
    .eq('detachment_id', detachmentId)
    .gte('work_date', periodStart)
    .lte('work_date', periodEnd)
    .neq('status', 'auto_resolved')

  // Final status update.
  await (supabase as any)
    .from('biometric_import_batches')
    .update({
      status: 'ready',
      dedup_event_count: eventRows.length,
      violation_count: liveViolationCount ?? 0,
      unmapped_count: unmappedCodes.size + ambiguousEvents.length,
    })
    .eq('id', batch.id)

  await logAuditEvent({
    action: AUDIT_ACTIONS.biometric.csv_upload,
    resourceType: 'biometric_import_batch',
    resourceId: batch.id,
    metadata: {
      detachment_id: detachmentId,
      period_start: periodStart,
      period_end: periodEnd,
      file_format: upload.format,
      row_count: parsed.scans.length,
      event_count: eventRows.length,
      violation_count: liveViolationCount ?? 0,
      unmapped_count: unmappedCodes.size + ambiguousEvents.length,
      parse_errors: parsed.errors.length,
    },
  })

  // UploadForm only pushes to the batch page on success; revalidate keeps Back/Forward fresh on Next 16.
  revalidatePath('/dashboard/admin/manhour/biometrics')
  return { ok: true, batchId: batch.id }
}
