// app/dashboard/admin/human-resources/employees/[id]/episode-actions.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { todayPHT } from '@/lib/datetime/pht'

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * Correct the dates on an EXISTING episode from the profile timeline.
 * Scope by row shape (spec §2):
 *  - open episode (exit_reason null): start only — closing a stint is
 *    submitMovement's job, never this editor's.
 *  - closed episode: start and/or end.
 *  - dateless legacy_array marker: REFUSED — that transformation is
 *    datePriorStint's (it must also flip source).
 * Dates can be corrected, not removed.
 */
export async function editEpisodeDates(
  episodeId: string,
  input: { start?: string; end?: string },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const gateRes = await requireAdminSectionEdit('human-resources', 'edit employment episodes')
  if (!gateRes.ok) return gateRes
  const rl = await rateGate('default_server_action', `user:${gateRes.access.userId}`, {
    userId: gateRes.access.userId,
    resourceType: 'employee_employment_episodes',
  })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'default_server_action').message }

  if (typeof episodeId !== 'string' || episodeId.trim() === '') return { ok: false, error: 'Invalid episode' }
  const wantsStart = input?.start != null
  const wantsEnd = input?.end != null
  if (!wantsStart && !wantsEnd) return { ok: false, error: 'Nothing to change' }
  for (const d of [input.start, input.end]) {
    if (d != null && !ISO_DATE_RE.test(d)) return { ok: false, error: 'Enter dates as YYYY-MM-DD' }
  }

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: row, error: readErr } = await (supabase as any)
    .from('employee_employment_episodes')
    .select('id, employee_id, source, start_date, end_date, exit_reason')
    .eq('id', episodeId)
    .maybeSingle()
  if (readErr || !row) return { ok: false, error: 'Episode not found' }

  if (row.source === 'legacy_array' && row.start_date === null) {
    return { ok: false, error: 'Undated prior-code markers are dated via the backfill worklist' }
  }
  const isOpen = row.exit_reason === null
  if (isOpen && wantsEnd) {
    return { ok: false, error: 'An open stint has no end date — file a movement to close it' }
  }

  const today = todayPHT()
  const newStart = wantsStart ? input.start! : (row.start_date as string | null)
  const newEnd = wantsEnd ? input.end! : (row.end_date as string | null)
  if (newStart && newStart > today) return { ok: false, error: 'Start date cannot be in the future' }
  if (newEnd && newEnd > today) return { ok: false, error: 'End date cannot be in the future' }
  if (newStart && newEnd && newStart > newEnd) return { ok: false, error: 'Start date must be on or before the end date' }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: updated, error } = await (supabase as any)
    .from('employee_employment_episodes')
    .update({
      ...(wantsStart ? { start_date: input.start } : {}),
      ...(wantsEnd ? { end_date: input.end } : {}),
    })
    .eq('id', episodeId)
    .select('id')
  if (error) {
    console.error('[episodes] date edit failed', error)
    return { ok: false, error: 'Could not save the dates. Please try again.' }
  }
  if ((updated ?? []).length === 0) return { ok: false, error: 'Row changed — refresh and retry' }

  // Keep the employee record's hire date in step with the OPEN stint. The
  // 20260728010000 trigger only syncs the OTHER direction (employees -> NULL
  // episode start, never overwriting a real value), so without this the two
  // fields diverge — the exact #751 defect class ("0.0 years" beside a
  // printed hire date), and the cohort chart (employees.start_date) would
  // disagree with the new-hire tile (episode-derived start) about this guard.
  const syncedHireDate = isOpen && wantsStart
  if (syncedHireDate) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: syncErr } = await (supabase as any)
      .from('employees')
      .update({ start_date: input.start })
      .eq('id', row.employee_id)
    if (syncErr) {
      console.error('[episodes] employee hire-date sync failed', syncErr)
      // The episode write already landed; retrying re-runs both updates
      // (episode update is idempotent at the same value), so this is safe.
      return { ok: false, error: 'Episode updated, but the employee hire date could not sync — retry to finish' }
    }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.employee.episode_date_edit,
    resourceType: 'employee_employment_episodes',
    resourceId: episodeId,
    metadata: {
      employee_id: row.employee_id,
      before: { start: row.start_date, end: row.end_date },
      after: { start: newStart, end: newEnd },
      synced_employee_start_date: syncedHireDate,
    },
  })
  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return { ok: true }
}
