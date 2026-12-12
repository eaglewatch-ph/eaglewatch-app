'use server'

import type { SupabaseClient } from '@supabase/supabase-js'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import { DdoGenerationError } from '@/lib/ddo/generation-error'
import { PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses'
import { DDO_SETTING_KEYS } from '@/lib/ddo/constants'
import { monthToPeriod, ddoSeqNo } from '@/lib/ddo/format'
import { buildDdoSnapshot, type RosterEmployee } from '@/lib/ddo/snapshot'
import type { DdoFirearm } from '@/lib/ddo/types'
import { resolveOpenRegenRequests } from '@/lib/ddo/regen'
import { excludeSystemFiledAos } from '@/lib/movements/system-filed'

type GenInput = { detachmentId: string; issuedDate: string; periodMonth: string; actorId: string | null }

/** Load each guard's latest assignment_order firearm fields, batched to respect
 *  the URL-length rule. First row per guard wins (ordered effective_date desc).
 *  System-filed AOs (roster-import returns, stale-leave sweep closers) are skipped:
 *  they carry no AO paperwork, so they must never be the firearm source. */
async function loadLatestFirearms(
  supabase: SupabaseClient,
  guardIds: string[],
): Promise<Map<string, DdoFirearm>> {
  const map = new Map<string, DdoFirearm>()
  if (guardIds.length === 0) return map
  const rows = await selectInChunks<{
    guard_id: string
    ao_firearm_kind: string | null
    ao_firearm_make_cal: string | null
    ao_firearm_serial: string | null
    ao_firearm_lic_validity: string | null
  }>(guardIds, (chunk) =>
    excludeSystemFiledAos(
      (supabase as any)
        .from('guard_movement_reports')
        .select('guard_id, ao_firearm_kind, ao_firearm_make_cal, ao_firearm_serial, ao_firearm_lic_validity')
        .eq('movement_type', 'assignment_order')
        .in('guard_id', chunk),
    ).order('effective_date', { ascending: false }),
  )
  for (const r of rows) {
    if (map.has(r.guard_id)) continue // first = latest (rows are desc by effective_date)
    map.set(r.guard_id, {
      kind: r.ao_firearm_kind ?? '',
      makeCal: r.ao_firearm_make_cal ?? '',
      serial: r.ao_firearm_serial ?? '',
      validity: r.ao_firearm_lic_validity ?? '',
    })
  }
  return map
}

/**
 * Reusable core: builds + inserts one immutable detachment_ddos record and
 * returns its id. PR3's bulk-all run loops this directly. Throws on failure.
 */
export async function createDetachmentDdo(supabase: SupabaseClient, opts: GenInput): Promise<string> {
  const { detachmentId, issuedDate, periodMonth, actorId } = opts

  // Gated for consistency + defence in depth, even though this export has
  // no auth check today and both of its siblings below (generateDetachmentDdo,
  // voidDetachmentDdo) already gate before calling into it. What actually
  // keeps THIS function safe right now is its first parameter: `supabase` is
  // a caller-supplied SupabaseClient rather than one this function creates
  // internally (cf. every other action in this file, which calls
  // `createClient()` itself) — so it is not reachable as its own POST
  // endpoint the way a normal 'use server' export is; a remote caller can't
  // hand it a live server-authenticated client through a function argument.
  // That safety is accidental, not structural: a future refactor that drops
  // the SupabaseClient param (e.g. to match its siblings' shape) would make
  // this directly callable and silently reopen it. This gate is what
  // prevents that.
  const gate = await requireAdminSectionEdit('clients', 'generate a duty detail order')
  if (!gate.ok) throw new DdoGenerationError(gate.error)

  const { data: det } = await (supabase as any)
    .from('detachments')
    .select('name, ddo_shift_hours')
    .eq('id', detachmentId)
    .maybeSingle()
  if (!det) throw new DdoGenerationError('Detachment not found.')

  // Active-workforce roster — everyone except the 5 terminal statuses.
  // Roster = employees homed here ∪ supervisors linked via detachment_supervisors
  // (a roving supervisor covering several sites appears on each site's DDO).
  const { data: homed, error: empErr } = await (supabase as any)
    .from('employees')
    .select('id, full_name, position, status, employee_type')
    .eq('detachment_id', detachmentId)
    .not('status', 'in', PERMANENT_OUT_STATUS_IN_LIST)
  if (empErr) {
    console.error('[ddo-generate] roster load failed', { detachmentId, error: empErr })
    throw new DdoGenerationError(userFacingDbError(empErr, 'Could not load the detachment roster. Please try again.'))
  }

  // Map each linked supervisor's employee id → their detachment-specific title.
  const { data: supRows } = await (supabase as any)
    .from('detachment_supervisors')
    .select('employee_id, position')
    .eq('detachment_id', detachmentId)
  const supervisorPositionByEmpId = new Map<string, string>()
  for (const r of (supRows ?? []) as { employee_id: string | null; position: string | null }[]) {
    if (r.employee_id && r.position && String(r.position).trim()) {
      supervisorPositionByEmpId.set(r.employee_id, String(r.position).trim())
    }
  }

  // Pull linked supervisors not already homed here (small set — one detachment's
  // supervisors; safely under the .in() URL-length limit).
  const homedIds = new Set(((homed ?? []) as { id: string }[]).map((e) => e.id))
  const missingSupIds = [...supervisorPositionByEmpId.keys()].filter((id) => !homedIds.has(id))
  let linkedSupEmps: any[] = []
  if (missingSupIds.length > 0) {
    const { data: extra } = await (supabase as any)
      .from('employees')
      .select('id, full_name, position, status, employee_type')
      .in('id', missingSupIds)
      .not('status', 'in', PERMANENT_OUT_STATUS_IN_LIST)
    linkedSupEmps = extra ?? []
  }

  const employees = [...((homed ?? []) as any[]), ...linkedSupEmps] as RosterEmployee[]

  const firearmsByGuardId = await loadLatestFirearms(supabase, employees.map((e) => e.id))

  // Freeze settings (signatories + agency header) at generation time.
  const { data: settings } = await (supabase as any)
    .from('app_settings')
    .select('key, value')
    .in('key', DDO_SETTING_KEYS as unknown as string[])
  const settingsMap = Object.fromEntries(((settings ?? []) as any[]).map((s) => [s.key, s.value]))

  const snapshot = buildDdoSnapshot(employees, firearmsByGuardId, settingsMap, supervisorPositionByEmpId)
  const period = monthToPeriod(periodMonth)

  // DDO No. = {issuedDate}-{seq}, seq = existing count for that issue date + 1.
  const { count } = await (supabase as any)
    .from('detachment_ddos')
    .select('id', { count: 'exact', head: true })
    .eq('issued_date', issuedDate)
  const ddoNo = ddoSeqNo(issuedDate, count ?? 0)

  const { data: inserted, error: insErr } = await (supabase as any)
    .from('detachment_ddos')
    .insert({
      detachment_id: detachmentId,
      ddo_no: ddoNo,
      issued_date: issuedDate,
      period_start: period.start,
      period_end: period.end,
      period_label: period.label,
      shift_hours: Number(det.ddo_shift_hours ?? 12) || 12,
      guard_count: snapshot.roster.length,
      snapshot,
      generated_by: actorId,
    })
    .select('id')
    .single()
  if (insErr) {
    console.error('[ddo-generate] insert failed', { detachmentId, error: insErr })
    throw new DdoGenerationError(userFacingDbError(insErr, 'Could not save the duty detail order. Please try again.'))
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.ddo.generate,
    resourceType: 'detachment_ddo',
    resourceId: inserted.id as string,
    metadata: { detachment_id: detachmentId, ddo_no: ddoNo, guard_count: snapshot.roster.length, period: period.label },
  }).catch(() => {})

  // A fresh DDO satisfies any pending "roster changed" request for this site (PR B).
  await resolveOpenRegenRequests(supabase, detachmentId, actorId).catch(() => {})

  return inserted.id as string
}

/** Server action invoked by the generator form. Gates on clients-edit, then
 *  delegates to the core. Returns the new record id for the client to redirect. */
export async function generateDetachmentDdo(
  detachmentId: string,
  issuedDate: string,
  periodMonth: string,
): Promise<{ ok: true; id: string } | { error: string }> {
  const gate = await requireAdminSectionEdit('clients', 'generate a duty detail order')
  if (!gate.ok) return { error: gate.error }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  try {
    const id = await createDetachmentDdo(supabase, {
      detachmentId, issuedDate, periodMonth, actorId: user?.id ?? null,
    })
    revalidatePath(`/dashboard/admin/clients/detachments/${detachmentId}/ddo`)
    return { ok: true, id }
  } catch (e) {
    // A DdoGenerationError was logged where it was thrown; anything else is unexpected, so keep its text in the server log.
    if (!(e instanceof DdoGenerationError)) console.error('[ddo-generate] unexpected failure', { detachmentId, error: e })
    // raw-db-error-ok: DdoGenerationError messages are fixed user-facing copy (see lib/ddo/generation-error.ts); anything else is replaced
    return { error: e instanceof DdoGenerationError ? e.message : 'Failed to generate DDO.' }
  }
}

/** Soft-delete (void) a DDO record. Mirrors the deployment_soundoff void shape. */
export async function voidDetachmentDdo(
  ddoId: string,
  reason: string,
): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdminSectionEdit('clients', 'void a duty detail order')
  if (!gate.ok) return { error: gate.error }
  const trimmed = (reason ?? '').trim().slice(0, 1000)
  if (!trimmed) return { error: 'A reason is required to void.' }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  const { data: row } = await (supabase as any)
    .from('detachment_ddos')
    .select('id, detachment_id, voided_at')
    .eq('id', ddoId)
    .maybeSingle()
  if (!row) return { error: 'DDO record not found.' }
  if (row.voided_at) return { error: 'This DDO is already voided.' }

  const { error } = await (supabase as any)
    .from('detachment_ddos')
    .update({ voided_at: new Date().toISOString(), voided_by: user?.id ?? null, void_reason: trimmed })
    .eq('id', ddoId)
  if (error) {
    console.error('[ddo-void] update failed', { ddoId, error })
    return { error: userFacingDbError(error, 'Could not void the duty detail order. Please try again.') }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.ddo.void,
    resourceType: 'detachment_ddo',
    resourceId: ddoId,
    metadata: { detachment_id: row.detachment_id, reason: trimmed },
  }).catch(() => {})

  revalidatePath(`/dashboard/admin/clients/detachments/${row.detachment_id}/ddo`)
  return { ok: true }
}
