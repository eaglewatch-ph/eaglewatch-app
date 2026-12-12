// lib/sa-payroll/corrections/gate.ts  (SERVER-ONLY: service-role client + the admin access snapshot)
//
// Who may correct or revert an SA sound-off: an admin-tier user who can EDIT the
// `reports-admin` section, never on their own record (owner decision). Kept server-only
// on purpose: pages and actions call it, client components only receive the plain boolean
// that `correctionControlsVisible` computes on the server (Tasks 10-12).
//
// The gate is split so an action can order its work safely (controller ruling F7):
//   1. requireCorrectorTier()  tier + reports-admin edit + admin client. Needs no saId, so it
//                              runs BEFORE any read that could leak data.
//   2. (the action reads the target's sa_id with the admin client)
//   3. assertNotOwnRecord()    the own-record check, fail closed on a lookup failure.
// requireCorrector(saId) is the composition, for callers that already know the saId.
import 'server-only'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { canEditSection } from '@/lib/admin-rbac/access'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { loadOwnEmployeeIds, OWN_LOOKUP_ERROR } from '@/lib/sa-payroll/own-employees'
import type { OwnEmployeeIds } from '@/lib/sa-payroll/own-employees'

/** The admin section the gate and its visibility mirror both key on. */
export const CORRECTOR_SECTION = 'reports-admin'

/** Completes "Only admins can …" in the gate's denial message. */
export const CORRECTOR_GATE_LABEL = 'correct SA sound-offs.'
export const OWN_RECORD_CORRECTION_ERROR = "You can't correct your own sound-offs — another admin has to."
export const CORRECTION_NO_SA_ERROR = "Couldn't identify the SA for this sound-off — try again."
export const CORRECTION_UNAVAILABLE_ERROR = 'Corrections are unavailable right now — try again later.'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AdminClient = any

export type CorrectorTier =
  | { ok: false; error: string }
  | { ok: true; actorId: string; admin: AdminClient }

/** Step 1: tier + reports-admin edit gate and the service-role client. No saId needed. */
export async function requireCorrectorTier(): Promise<CorrectorTier> {
  const gate = await requireAdminSectionEdit(CORRECTOR_SECTION, CORRECTOR_GATE_LABEL)
  if (!gate.ok) return { ok: false, error: gate.error }
  if (!hasAdminClient()) return { ok: false, error: CORRECTION_UNAVAILABLE_ERROR }
  return { ok: true, actorId: gate.access.userId, admin: createAdminClient() }
}

/** Step 3: the actor may not correct a sound-off of their own record (primary + alias
 *  employee rows, read with the service role). Fails CLOSED when the lookup fails. */
export async function assertNotOwnRecord(
  actor: { actorId: string; admin: AdminClient },
  saId: string,
): Promise<{ ok: false; error: string } | { ok: true }> {
  // Fail closed: a missing target id must never read as "not the actor's own record".
  if (!saId) return { ok: false, error: CORRECTION_NO_SA_ERROR }
  const own = await loadOwnEmployeeIds(actor.admin, actor.actorId)
  if (!own.ok) return { ok: false, error: OWN_LOOKUP_ERROR }
  if (own.ids.has(saId)) return { ok: false, error: OWN_RECORD_CORRECTION_ERROR }
  return { ok: true }
}

/** Both steps, for a caller that already holds the target's sa_id. */
export async function requireCorrector(saId: string): Promise<CorrectorTier> {
  const tier = await requireCorrectorTier()
  if (!tier.ok) return tier
  const own = await assertNotOwnRecord(tier, saId)
  if (!own.ok) return { ok: false, error: own.error }
  return tier
}

/** Pure mirror of requireCorrector for BUTTON VISIBILITY (Fix, Revert, Retry, Cancel).
 *  Takes the AdminAccess snapshot (NOT SaAccess — that type has no classifications or
 *  restriction set). The page-vs-action parity table in gate.test.ts keeps the two in step. */
// Deliberately omits hasAdminClient(): buttons may show when the service-role env is missing; the action then answers "unavailable".
export function correctionControlsVisible(i: {
  access: AdminAccess | null
  saId: string
  own: OwnEmployeeIds
}): boolean {
  return !!i.saId && !!i.access && i.access.isAdmin && canEditSection(i.access, CORRECTOR_SECTION) && i.own.ok && !i.own.ids.has(i.saId)
}
