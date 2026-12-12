'use server'

// Server-side counterpart to ProfileFacts.tsx. ProfileFacts is a 'use client'
// component that queries `employees` from the browser — no server gate can
// protect a browser query, and loadEmployeePii is server-only, so
// recruitment_benefit_used (closed to `authenticated` by the employees
// column grant) has to come from here instead. start_date stays open but is
// returned alongside it so the client makes one call, not two.

import { requireSupervisorOrAdmin, requireUser } from '@/lib/auth'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createClient } from '@/lib/supabase/server'
import { loadOneEmployeePii } from '@/lib/employees/pii-lookup'

export type ProfileFacts = {
  startDate: string | null
  recruitmentBenefitUsed: boolean
}

/**
 * Read fetcher, not a write — mirrors decision-support-actions.ts's
 * fetchDutyCountBeforeLeave sibling: requireSupervisorOrAdmin() only, no
 * requireSectionEdit. ProfileFacts renders inside forms (e.g.
 * VacationLeaveForm) reached from both the admin movement queue and the
 * supervisor roster (lib/movements/form-registry.tsx), so the gate has to
 * admit supervisors while still rejecting guards.
 */
// authz-ok: supervisor-reachable — supervisors-portal/roster/RosterTable.tsx imports this admin form directly (and lib/movements/form-registry.tsx drives it from both surfaces), so a section gate would deny its real audience; requireSupervisorOrAdmin is the correct axis
export async function fetchProfileFacts(guardId: string): Promise<ProfileFacts> {
  await requireSupervisorOrAdmin()
  // Rate-limited rather than allowlisted as a read-only fetcher. It reads a
  // closed column with the service-role client and takes an arbitrary guard id,
  // so an unbounded caller could walk the roster one id at a time — which is
  // exactly what the column grant exists to stop.
  const user = await requireUser()
  const limit = await gate('default_server_action', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) throw rateLimitError(limit, 'default_server_action')
  const supabase = await createClient()
  const [{ data: emp }, pii] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('employees').select('start_date').eq('id', guardId).maybeSingle(),
    loadOneEmployeePii(
      guardId,
      ['recruitment_benefit_used'],
      'requireSupervisorOrAdmin() in forms/shared/profile-facts-actions.ts',
    ),
  ])
  return {
    startDate: emp?.start_date ?? null,
    recruitmentBenefitUsed: Boolean(pii?.recruitment_benefit_used),
  }
}
