// app/dashboard/admin/training/invite-actions.ts
'use server'
import { createAdminClient, createAdminClientAs } from '@/lib/supabase/admin'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { sendTrainingInviteEmail } from '@/lib/training/invite-send'
import { notifyAdmins } from '@/lib/notifications/admin-notify'

type Result = { ok: true; debugUrl?: string } | { ok: false; error: string }

export async function sendTrainingInvite(employeeId: string, email: string): Promise<Result> {
  const g = await requireSectionEdit('training')
  if (!g.ok) return { ok: false, error: 'You do not have permission to send training invites.' }
  if (!g.access.isAdmin) return { ok: false, error: 'You do not have permission to send training invites.' }
  const operatorId = g.access.userId

  const rl = await gate('training_invite_send', `user:${operatorId}`, { userId: operatorId, resourceType: 'training_invite' })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'training_invite_send').message }

  const admin = createAdminClient()
  // pii-read: service-role — requireSectionEdit('training') + an explicit isAdmin check at the top of this action
  const { data: emp } = await admin.from('employees')
    .select('id, full_name, email, status').eq('id', employeeId).maybeSingle()
  if (!emp) return { ok: false, error: 'Employee not found.' }

  const target = (email || emp.email || '').trim().toLowerCase()
  if (!target.includes('@')) return { ok: false, error: 'Enter a valid email address for this guard.' }

  const send = await sendTrainingInviteEmail({
    employeeId, email: target, guardName: emp.full_name ?? 'Guard', invitedBy: operatorId,
  })
  if (!send.ok) return { ok: false, error: send.error ?? 'Could not send the invite.' }

  if (target !== (emp.email ?? '').toLowerCase()) {
    // As the operator (x-ew-actor): the employee edit history names them (#2746).
    await createAdminClientAs(operatorId).from('employees').update({ email: target }).eq('id', employeeId)
  }

  await notifyAdmins({
    allFailed: 'queue',
    type: 'training.invite_sent', priority: 'low', resourceType: 'employees', resourceId: employeeId,
    title: 'Training invite sent', body: `${emp.full_name ?? 'A guard'} was invited to training (${target}).`,
    payload: { employee_id: employeeId },
  }).catch(() => {})

  return { ok: true, debugUrl: send.debug?.inviteUrl }
}
