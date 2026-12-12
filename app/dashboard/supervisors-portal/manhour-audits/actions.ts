'use server'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { withRateLimit } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { revalidatePath } from 'next/cache'
import { requireSectionEdit } from '@/lib/admin-rbac/require'

// NOTE: crosscheck.response_recorded is reserved for a future active admin-notify;
// PR3's mechanism is passive surfacing of the response in the admin reconcile queue (G4).

type Result = { ok: true } | { ok: false; error: string }

/**
 * withRateLimit passes (user, ...args) to the handler — user is the
 * resolved auth user; the actual action args follow.
 */
async function _justifyViolation(
  user: { id: string },
  violationId: string,
  response: string,
): Promise<Result> {
  // Role + scope check — RLS also enforces this at DB level.
  await requireSupervisorOrAdmin()

  // RBAC v2: role gate proves supervisor-or-admin; requireSectionEdit narrows
  // WHICH admin, keyed to this page's section (reports-supervisor).
  // Supervisors pass through requireSectionEdit untouched — admins only.
  const rbacGate = await requireSectionEdit('reports-supervisor')
  if (!rbacGate.ok) return { ok: false, error: rbacGate.error }

  const text = response.trim()
  if (!text) return { ok: false, error: 'A justification is required.' }

  const supabase = await createClient()
  // RLS (Task 1 migration) restricts this row to covered detachments.
  // The column GRANT restricts the columns to the three response fields.
  // We whitelist the same three columns here as a defence-in-depth measure.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any)
    .from('biometric_violations')
    .update({
      supervisor_response: text,
      supervisor_responded_at: new Date().toISOString(),
      supervisor_responded_by: user.id,
    })
    .eq('id', violationId)
    .eq('status', 'pending') // only respond before admin disposition

  if (error) return { ok: false, error: error.message }

  await logAuditEvent({
    action: AUDIT_ACTIONS.crosscheck.supervisor_justify,
    resourceType: 'biometric_violation',
    resourceId: violationId,
    metadata: {},
  })

  revalidatePath('/dashboard/supervisors-portal/manhour-audits')
  return { ok: true }
}

export const justifyViolation = withRateLimit(null, _justifyViolation)

async function _bulkJustifyAudit(
  user: { id: string },
  violationIds: string[],
  response: string,
): Promise<Result> {
  // Role + scope check.
  await requireSupervisorOrAdmin()

  // See _justifyViolation for why this pairing and this section key.
  const rbacGate = await requireSectionEdit('reports-supervisor')
  if (!rbacGate.ok) return { ok: false, error: rbacGate.error }

  const text = response.trim()
  if (!text || violationIds.length === 0) return { ok: false, error: 'Nothing to justify.' }

  const supabase = await createClient()
  const now = new Date().toISOString()

  // Chunk at 50 to respect URL-length limits (CLAUDE.md hard rule).
  for (let i = 0; i < violationIds.length; i += 50) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any)
      .from('biometric_violations')
      .update({
        supervisor_response: text,
        supervisor_responded_at: now,
        supervisor_responded_by: user.id,
      })
      .in('id', violationIds.slice(i, i + 50))
      .eq('status', 'pending')
    if (error) return { ok: false, error: error.message }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.crosscheck.supervisor_justify,
    resourceType: 'biometric_violation',
    resourceId: violationIds[0],
    metadata: { bulk: violationIds.length },
  })

  revalidatePath('/dashboard/supervisors-portal/manhour-audits')
  return { ok: true }
}

export const bulkJustifyAudit = withRateLimit(null, _bulkJustifyAudit)
