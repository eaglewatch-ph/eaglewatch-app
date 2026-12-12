'use server'

// Commit half of the AWOL pipeline-backfill workbench (PR5). Creates
// UNCONFIRMED awol_cases rows for owner-selected pipeline-status guards —
// cases only: no status writes, no movements, no letters, no notifications.
// Idempotent (server re-verifies every guard; the one-open-case partial
// unique index catches races); safe to re-run.

// No revalidatePath in commitAwolBackfill: BackfillClient router.refresh()es on success and on a
// rejected call (one render per click).
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { requireUser } from '@/lib/auth'
// Aliased import — this file binds `gate` to the RBAC result below (#601 trap).
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { todayPHT } from '@/lib/datetime/pht'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { computeGateForGuard } from '@/lib/awol/sweep'
import { isPipelineBypassStatus, validateBackfillDate } from '@/lib/awol/backfill-pure'

const BACKFILL_CAP = 200

export type BackfillCommitRow = {
  employeeId: string
  /** Owner-edited or DTR-prefilled 'YYYY-MM-DD', or null (case born no_attendance). */
  lastDutyDate: string | null
  /** Where the date came from — recorded in the per-case audit row. */
  lastDutySource: 'manual' | 'dtr' | 'none'
}

export type BackfillCommitResult =
  | { ok: true; data: { created: number; skipped: { key: string; reason: string }[]; failed: { key: string; error: string }[] } }
  | { ok: false; error: string }

export async function commitAwolBackfill(rowsIn: BackfillCommitRow[]): Promise<BackfillCommitResult> {
  const gate = await requireAdminSectionEdit('deployment', 'backfill AWOL cases')
  if (!gate.ok) return { ok: false, error: gate.error ?? 'Not authorized.' }

  const user = await requireUser()
  const limit = await rateGate('awol_backfill', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'awol_backfill').message }

  // Dedupe by employeeId, drop empties, cap.
  const seen = new Set<string>()
  const rows: BackfillCommitRow[] = []
  for (const r of rowsIn ?? []) {
    if (!r?.employeeId || seen.has(r.employeeId)) continue
    seen.add(r.employeeId)
    rows.push({ employeeId: r.employeeId, lastDutyDate: r.lastDutyDate ?? null, lastDutySource: r.lastDutySource ?? 'none' })
  }
  if (rows.length === 0) return { ok: false, error: 'Nothing selected.' }
  if (rows.length > BACKFILL_CAP) return { ok: false, error: `Too many guards selected (max ${BACKFILL_CAP} per run).` }

  const today = todayPHT()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sbAdmin: any = createAdminClient()

  // Server-side re-verification — the client list is never trusted.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const empRows = await selectInChunks<any>(rows.map((r) => r.employeeId), (chunk) =>
    sbAdmin.from('employees').select('id, full_name, guard_code, status, detachment_id').in('id', chunk))
  const empById = new Map(empRows.map((e) => [e.id, e]))
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const openCases = await selectInChunks<any>(rows.map((r) => r.employeeId), (chunk) =>
    sbAdmin.from('awol_cases').select('id, employee_id').is('closed_at', null).in('employee_id', chunk))
  const hasOpenCase = new Set(openCases.map((c) => c.employee_id))

  const skipped: { key: string; reason: string }[] = []
  const failed: { key: string; error: string }[] = []
  let created = 0

  // Sequential per-row loop with error isolation — one bad row never blocks
  // the rest, and each insert gets a fresh gate computation.
  for (const r of rows) {
    const emp = empById.get(r.employeeId)
    const key = emp?.guard_code || emp?.full_name || r.employeeId
    try {
      if (!emp) { skipped.push({ key, reason: 'employee not found' }); continue }
      if (!isPipelineBypassStatus(emp.status)) { skipped.push({ key, reason: `status is now "${emp.status}" — out of scope` }); continue }
      if (hasOpenCase.has(emp.id)) { skipped.push({ key, reason: 'already has an open case (sweep got there first)' }); continue }
      const v = validateBackfillDate(r.lastDutyDate, today)
      if (!v.ok) { failed.push({ key, error: v.error }); continue }

      // Exact Part-2 case shape: gate-computed hold state via the same helper
      // the sweep uses. current_notice_sequence stays at its default 0
      // (sequence-restart, Option 1) — no synthetic notice rows.
      const g = await computeGateForGuard(sbAdmin, emp.id, emp.detachment_id ?? null, r.lastDutyDate, today)
      const { data: ins, error: insErr } = await sbAdmin.from('awol_cases').insert({
        employee_id: emp.id,
        detachment_id: emp.detachment_id ?? null,
        last_duty_date: r.lastDutyDate,
        period_code: g.periodCode,
        dmc_document_id: g.dmcDocumentId,
        hold_state: g.state,
        detection_reason: 'status_without_case',
      }).select('id').single()
      if (insErr) {
        // A 23505 unique-violation means the sweep/another run opened the case
        // between our pre-check and here — same outcome as the pre-check skip.
        if ((insErr as { code?: string }).code === '23505') {
          skipped.push({ key, reason: 'already has an open case (sweep got there first)' })
        } else {
          failed.push({ key, error: 'Could not create the case.' })
        }
        continue
      }
      created++

      void logAuditEvent({
        action: AUDIT_ACTIONS.awol.backfill,
        resourceType: 'awol_case',
        resourceId: ins.id,
        metadata: {
          employee_id: emp.id,
          prior_status: emp.status,
          last_duty_date: r.lastDutyDate,
          last_duty_source: r.lastDutySource,
          hold_state: g.state,
        },
      }).catch(() => {})
    } catch (e) {
      failed.push({ key, error: e instanceof Error ? e.message : 'Unexpected error' })
    }
  }

  // One bulk-summary row on top of the per-case rows (bulk-confirm precedent).
  void logAuditEvent({
    action: AUDIT_ACTIONS.awol.backfill,
    metadata: {
      bulk: true,
      requested: rows.length,
      created,
      skipped: skipped.length,
      failed: failed.length,
      actor_user_id: user.id,
    },
  }).catch(() => {})

  return { ok: true, data: { created, skipped, failed } }
}
