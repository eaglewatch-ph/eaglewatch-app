'use server'

// Server action behind the "🔔 Nudge supervisor" button on Overdue · AWOL
// Unverified rows. Notifies the supervisors of the guard's CURRENT detachment
// (employees.detachment_id, falling back to the report's) to verify an overdue
// guard, logs the nudge (admin-owned history table), and throttles repeats.
// The target is the same site the row's supervisor contact shows
// (contactDetachmentId, #3017 / #2627), so a reassigned guard's nudge reaches
// the supervisors the admin sees, not the old site's (#3020).

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { contactDetachmentId } from '@/lib/movements/supervisor-site'
import { canNudge, NUDGE_THROTTLE_HOURS } from './nudge-throttle'

export async function nudgeOverdueSupervisor(
  movementId: string,
): Promise<{ ok: true; nudgedAt: string } | { error: string }> {
  // requireAdmin() proves the role; requireSectionEdit is the classification
  // axis on top — neither is sufficient alone (requireSectionEdit waves every
  // non-admin through, and requireAdmin() admits an admin whose classification
  // is read-only on this section). 'deployment' because the Nudge button is on
  // the tracker under /dashboard/admin/deployment/guard-movement/tracker, and
  // this write has an outward effect (an email/notification to supervisors).
  await requireAdmin()
  const sectionGate = await requireSectionEdit('deployment')
  if (!sectionGate.ok) return { error: sectionGate.error }

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user?.id) return { error: 'Not signed in.' }

  // Per-user rate limit (defense-in-depth over the per-movement 6h throttle).
  const limit = await gate('default_server_action', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  // Load the overdue movement (guard + detachment).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: mv } = await (supabase as any)
    .from('guard_movement_reports')
    .select('id, guard_id, detachment_id')
    .eq('id', movementId)
    .maybeSingle()
  if (!mv) return { error: 'Movement not found.' }
  if (!mv.detachment_id) return { error: 'No detachment on record to notify.' }

  // Throttle: block if nudged within the window.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: last } = await (supabase as any)
    .from('overdue_supervisor_nudges')
    .select('nudged_at')
    .eq('movement_id', movementId)
    .order('nudged_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  const nowISO = new Date().toISOString()
  if (!canNudge(last?.nudged_at ?? null, nowISO)) {
    return { error: `Already nudged in the last ${NUDGE_THROTTLE_HOURS}h. Try again later.` }
  }

  // Resolve the guard label for the message and the guard's current site.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: emp, error: empError } = await (supabase as any)
    .from('employees')
    .select('full_name, guard_code, detachment_id')
    .eq('id', mv.guard_id)
    .maybeSingle()
  // The read decides the recipient: a failed one must not read as "no current site" and nudge the old site (the log row would also start the throttle).
  if (empError) return { error: 'Could not load the guard\'s current site. Try again.' }
  const guardLabel = emp
    ? `${emp.full_name ?? 'A guard'}${emp.guard_code ? ` (${emp.guard_code})` : ''}`
    : 'A guard'
  // Same resolution as the tracker row's contact; the report's site is the fallback.
  const targetDetachmentId =
    contactDetachmentId({ detachment_id: mv.detachment_id, current_detachment_id: emp?.detachment_id ?? null }) ?? mv.detachment_id

  // Notify the target site's supervisors (handles recipient resolution + the
  // no-supervisor fallback internally; title/body are rendered directly by the
  // supervisor inbox, so no notification-kind registration is needed).
  await notifySupervisors({
    allFailed: 'queue',
    type: 'overdue.nudge',
    priority: 'high',
    detachmentId: targetDetachmentId,
    title: 'Overdue guard — please verify',
    body: `${guardLabel} is past their expected return with no closing movement. Please verify: file Back-to-Duty if they returned, or escalate AWOL.`,
    payload: { movement_id: movementId, guard_id: mv.guard_id },
  })

  // Log the nudge (service-role — table has no INSERT grant to authenticated).
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (admin as any).from('overdue_supervisor_nudges').insert({
    movement_id: movementId,
    guard_id: mv.guard_id ?? null,
    detachment_id: targetDetachmentId,
    nudged_by: user.id,
    nudged_at: nowISO,
  })

  return { ok: true, nudgedAt: nowISO }
}
