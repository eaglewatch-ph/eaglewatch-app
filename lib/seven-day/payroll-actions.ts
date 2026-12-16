'use server'
//
// The "Payroll list" export of the 7th-Day Duty tab: the approved days of one client, payroll batch and period (seven_day_payroll_rows, INVOKER: row security decides what the
// viewer reads). Authorization (h13): the reports-sa view gate plus the tab's role rule; a denial THROWS. Fixed failure words, never the database's text; the rows are read in
// pages (fetchAllRows, the RPC order is total) so more than 1,000 rows are never cut. The browser builds the file. One audit row: ids and a count, never a reason.
import { assertSectionView } from '@/lib/admin-rbac/require'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { getAuthUser } from '@/lib/auth'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { isAdminRole } from '@/lib/roles'
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { createClient } from '@/lib/supabase/server'
import { isUuid } from '@/lib/uuid'
import { REASON_PRESET_LABELS, isReasonPreset } from './presets'
import type { PayrollExportFile } from './payroll-types'

const FAILED = 'Could not build the payroll list. Try again.'
const PAYROLL_HEADERS = ['Guard', 'Code', 'Detachment', 'Date', 'Shift', 'Day #', 'Reason', 'Approved by', 'Approved at (PHT)']

type RpcRow = {
  duty_id: string; guard_name: string | null; guard_code: string | null; detachment_name: string | null; work_date: string; shift: string | null; day_number: number
  reason_preset: string; reason_text: string; approved_by: string | null; approved_at: string
}

export async function exportSevenDayPayroll(clientKind: string, batchId: string, periodId: string): Promise<{ ok: true; data: PayrollExportFile } | { error: string }> {
  await assertSectionView('reports-sa')
  const user = await getAuthUser()
  if (!user) throw new Error('Forbidden: not signed in')
  const roles = (await getCurrentUserRoles()) as string[]
  if (!isAdminRole(roles) && !roles.includes('sa') && !roles.includes('supervisor')) throw new Error('Forbidden: SA or admin role required')
  if ((clientKind !== 'mcdonalds' && clientKind !== 'planet-sports') || !isUuid(batchId) || !isUuid(periodId)) return { error: FAILED }
  const limit = await gate('default_server_action', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = (await createClient()) as any
    const rows = await fetchAllRows<RpcRow>(
      () => db.rpc('seven_day_payroll_rows', { p_client_kind: clientKind, p_batch_id: batchId, p_period_id: periodId }),
      1000,
      { tiebreak: ['guard_name', 'work_date', 'duty_id'] },
    )
    const { data: period } = await db.from('payroll_periods').select('start_date, end_date, batch_id').eq('id', periodId).maybeSingle()
    const { data: batch } = await db.from('payroll_batches').select('batch_number').eq('id', batchId).maybeSingle()
    if (!period || !batch) return { error: FAILED }
    const file: PayrollExportFile = {
      filename: `7th-day-duty-payroll-${clientKind}-batch-${batch.batch_number}-${period.start_date}-to-${period.end_date}.xlsx`,
      sheetName: '7th-day duty',
      headers: PAYROLL_HEADERS,
      rows: rows.map((r) => [
        r.guard_name ?? '', r.guard_code ?? '', r.detachment_name ?? '', r.work_date, r.shift ?? '', r.day_number,
        `${isReasonPreset(r.reason_preset) ? REASON_PRESET_LABELS[r.reason_preset] : r.reason_preset}: ${r.reason_text}`,
        r.approved_by ?? '', formatPhtDateTime(new Date(r.approved_at), 'medium'),
      ]),
    }
    await logAuditEvent({ action: AUDIT_ACTIONS.seven_day.payroll_export, resourceType: 'payroll_period', resourceId: periodId, metadata: { clientKind, batchId, count: rows.length } })
    return { ok: true, data: file }
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    return { error: FAILED }
  }
}
