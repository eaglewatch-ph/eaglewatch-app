// lib/sa-payroll/decider-gate.ts
//
// The ONE gate for every SA-payroll write that decides or reviews a DMC (approve / deny / send back, day ticks): an admin with reports-admin
// edit, never on their own DMC (owner decision 2026-09-30). Since 20260930170000 no session can change a DMC, so the caller writes with the
// returned service-role `writer` and this gate is the enforcement. Also returns the state it read so a write can compare-and-set on it.
// Lives here (not in actions.ts) because a 'use server' file may only export async functions and two action files share it.

import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { ADMIN_ONLY_REVIEW_LABEL, OWN_DMC_ERROR, isOwnDmc } from './review-authority'
import { loadOwnEmployeeIds, OWN_LOOKUP_ERROR } from './own-employees'

/* eslint-disable @typescript-eslint/no-explicit-any */

export type DmcState = { sa_id: string; review_status: string; submitted_at: string | null }

export async function requireDecider(payrollDmcId: string): Promise<
  | { error: string; writer: null; userId: null; dmc: null }
  | { error: null; writer: any; userId: string; dmc: DmcState }
> {
  const denied = (error: string) => ({ error, writer: null, userId: null, dmc: null }) as const
  const gate = await requireAdminSectionEdit('reports-admin', ADMIN_ONLY_REVIEW_LABEL)
  if (!gate.ok) return denied(gate.error)
  if (!hasAdminClient()) return denied('Reviewing is unavailable right now — try again later.')
  const supabase = await createClient()
  const writer = createAdminClient()
  const [{ data: dmc, error: readErr }, own] = await Promise.all([
    (supabase as any).from('sa_payroll_dmcs').select('sa_id, review_status, submitted_at').eq('id', payrollDmcId).maybeSingle(),
    // Fail CLOSED: every record this user is (primary + aliases), past RLS.
    loadOwnEmployeeIds(writer, gate.access.userId),
  ])
  if (!own.ok) return denied(OWN_LOOKUP_ERROR)
  if (readErr) return denied('Could not load this DMC — try again.')
  if (!dmc) return denied('DMC not found.')
  if (isOwnDmc(own.ids, dmc.sa_id)) return denied(OWN_DMC_ERROR)
  return { error: null, writer, userId: gate.access.userId, dmc }
}
