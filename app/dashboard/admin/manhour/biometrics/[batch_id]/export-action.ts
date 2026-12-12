'use server'

import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import * as XLSX from 'xlsx'
import { renderToBuffer } from '@react-pdf/renderer'
import { CrosscheckPdf } from './crosscheck-pdf'
import { TYPE_LABELS } from '@/lib/manhour/violation-labels'
import { requireSectionView } from '@/lib/admin-rbac/require'

/** Fetch the batch's period bounds and detachment — shared by both export actions. */
async function loadBatchMeta(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  batchId: string,
): Promise<{ detachment_id: string; period_start: string; period_end: string; detachment_name: string } | null> {
  const { data: batch } = await supabase
    .from('biometric_import_batches')
    .select('detachment_id, period_start, period_end, detachments!detachment_id(name)')
    .eq('id', batchId)
    .maybeSingle()
  if (!batch) return null
  return {
    detachment_id: batch.detachment_id,
    period_start: batch.period_start,
    period_end: batch.period_end,
    detachment_name: batch.detachments?.name ?? '',
  }
}

export async function exportCrosscheckXlsx(
  batchId: string,
): Promise<{ ok: true; base64: string; filename: string } | { ok: false; error: string }> {
  await requireAdmin()
  const view = await requireSectionView('manhour')
  if (!view.ok) return { ok: false, error: view.error }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = (await createClient()) as any

  // Load batch to get period bounds (period-scoped export matches the period-scoped queue).
  const meta = await loadBatchMeta(supabase, batchId)
  if (!meta) return { ok: false, error: 'Batch not found.' }

  const { data: rows, error } = await supabase
    .from('biometric_violations')
    .select(
      'work_date, shift, violation_type, violation_data, status, guard_id, detachment_id, employees!guard_id(full_name, guard_code), detachments!detachment_id(name)',
    )
    .eq('detachment_id', meta.detachment_id)
    .gte('work_date', meta.period_start)
    .lte('work_date', meta.period_end)
    .neq('status', 'auto_resolved')
    .order('work_date', { ascending: true })

  if (error) return { ok: false, error: error.message }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sheet = (rows ?? []).map((r: any) => {
    // Guard may be deleted post-import — fall back to a traceable placeholder
    const unknownFallback = `[unknown ${r.guard_id?.slice(0, 8) ?? ''}]`
    return {
      'Guard Code': r.employees?.guard_code ?? unknownFallback,
      'Guard Name': r.employees?.full_name ?? unknownFallback,
      Detachment: r.detachments?.name ?? '',
      'Work Date': r.work_date,
      Shift: r.shift,
      'Violation Type': TYPE_LABELS[r.violation_type] ?? r.violation_type,
      Detail: Object.entries(r.violation_data ?? {})
        .map(([k, v]) => `${k}: ${v}`)
        .join('; '),
      Status: r.status,
    }
  })

  const wb = XLSX.utils.book_new()
  const ws = XLSX.utils.json_to_sheet(sheet)
  // Auto-size columns (approximate)
  const colWidths = [
    { wch: 14 }, // Guard Code
    { wch: 28 }, // Guard Name
    { wch: 28 }, // Detachment
    { wch: 12 }, // Work Date
    { wch: 6 },  // Shift
    { wch: 22 }, // Violation Type
    { wch: 50 }, // Detail
    { wch: 14 }, // Status
  ]
  ws['!cols'] = colWidths
  XLSX.utils.book_append_sheet(wb, ws, 'Crosscheck')

  const buf: ArrayBuffer = XLSX.write(wb, { type: 'array', bookType: 'xlsx' })
  const base64 = Buffer.from(buf).toString('base64')

  return { ok: true, base64, filename: `crosscheck-${meta.period_start}-to-${meta.period_end}.xlsx` }
}

export async function exportCrosscheckPdf(
  batchId: string,
): Promise<{ ok: true; base64: string; filename: string } | { ok: false; error: string }> {
  await requireAdmin()
  const view = await requireSectionView('manhour')
  if (!view.ok) return { ok: false, error: view.error }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = (await createClient()) as any

  const meta = await loadBatchMeta(supabase, batchId)
  if (!meta) return { ok: false, error: 'Batch not found.' }

  const { data: rows, error } = await supabase
    .from('biometric_violations')
    .select(
      'work_date, shift, violation_type, violation_data, status, guard_id, detachment_id, employees!guard_id(full_name, guard_code), detachments!detachment_id(name)',
    )
    .eq('detachment_id', meta.detachment_id)
    .gte('work_date', meta.period_start)
    .lte('work_date', meta.period_end)
    .neq('status', 'auto_resolved')
    .order('work_date', { ascending: true })

  if (error) return { ok: false, error: error.message }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const violations = (rows ?? []).map((r: any) => {
    const unknownFallback = `[unknown ${r.guard_id?.slice(0, 8) ?? ''}]`
    return {
      guardCode: r.employees?.guard_code ?? unknownFallback,
      guardName: r.employees?.full_name ?? unknownFallback,
      detachment: r.detachments?.name ?? meta.detachment_name,
      workDate: r.work_date as string,
      shift: r.shift as string,
      violationType: TYPE_LABELS[r.violation_type] ?? r.violation_type,
      detail: Object.entries(r.violation_data ?? {})
        .map(([k, v]) => `${k}: ${v}`)
        .join('; '),
      status: r.status as string,
    }
  })

  const buffer = await renderToBuffer(
    CrosscheckPdf({
      detachmentName: meta.detachment_name,
      periodStart: meta.period_start,
      periodEnd: meta.period_end,
      violations,
    }),
  )

  return {
    ok: true,
    base64: buffer.toString('base64'),
    filename: `crosscheck-${meta.period_start}-to-${meta.period_end}.pdf`,
  }
}
