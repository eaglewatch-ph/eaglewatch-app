// lib/dar/handover-write.ts
//
// The DB half of a handover-note save, shared by the saveHandoverNote ACTION (autosave + conditional write) and by
// submitDarForDate (accepted filing suggestions ride inside the submit — Codex recheck R1). No gate and no rate limit
// here: both callers have already passed requireSupervisorCoverageOrAdmin, and the submit has its own limit.
// Deliberately NOT a 'use server' file — a server action is its own POST endpoint, and this core must stay
// unreachable except through a gated caller.
import 'server-only'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'

export type HandoverWriteResult = { ok: true } | { error: string; superseded?: true }
const SAVE_FAILED = 'Could not save the handover note. Please try again.'
const CLEAR_FAILED = 'Could not clear the handover note. Please try again.'
const SUPERSEDED = { error: 'Handover note changed since the check — not applied', superseded: true } as const

export async function writeHandoverNote(args: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any
  access: { userId: string; employeeId: string | null; role: string }
  detachmentId: string
  workDate: string
  shift: 'DS' | 'NS'
  notes: string
  expectedNotes?: string
}): Promise<HandoverWriteResult> {
  const { supabase, access } = args

  const trimmed = args.notes.trim()

  if (args.expectedNotes === undefined) {
    // Unconditional autosave — byte-identical to the pre-existing behavior.
    if (trimmed.length === 0) {
      // Empty → delete any existing row for this shift. Supervisors and
      // covering supervisors hold a DELETE policy since 20261005100200;
      // before it this silently matched nothing. Zero rows is still ok — a
      // never-saved note has nothing to delete — so only the error counts.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error } = await (supabase as any)
        .from('dar_handover_notes')
        .delete()
        .eq('detachment_id', args.detachmentId)
        .eq('work_date', args.workDate)
        .eq('shift', args.shift)
        .select('detachment_id')
      if (error) {
        console.error('[dar] handover clear failed', { detachmentId: args.detachmentId, error })
        return { error: userFacingDbError(error, CLEAR_FAILED) }
      }
      return { ok: true }
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any).from('dar_handover_notes').upsert({
      detachment_id: args.detachmentId,
      work_date: args.workDate,
      shift: args.shift,
      notes: trimmed,
      supervisor_id: access.employeeId,
    }, { onConflict: 'detachment_id,work_date,shift' })
    if (error) {
      console.error('[dar] handover save failed', { detachmentId: args.detachmentId, error })
      return { error: userFacingDbError(error, SAVE_FAILED) }
    }
  } else {
    // Conditional write (spec §17.5.3): the UPDATE/DELETE carries the
    // checked original in its WHERE and must affect exactly one row.
    const expected = args.expectedNotes.trim()
    if (trimmed.length === 0) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data, error } = await (supabase as any)
        .from('dar_handover_notes')
        .delete()
        .eq('detachment_id', args.detachmentId)
        .eq('work_date', args.workDate)
        .eq('shift', args.shift)
        .eq('notes', expected)
        .select('detachment_id')
      if (error) {
        console.error('[dar] handover conditional clear failed', { detachmentId: args.detachmentId, error })
        return { error: userFacingDbError(error, CLEAR_FAILED) }
      }
      if ((!data || data.length === 0) && expected.length !== 0) return { ...SUPERSEDED }
    } else {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data, error } = await (supabase as any)
        .from('dar_handover_notes')
        .update({ notes: trimmed, supervisor_id: access.employeeId })
        .eq('detachment_id', args.detachmentId)
        .eq('work_date', args.workDate)
        .eq('shift', args.shift)
        .eq('notes', expected)
        .select('detachment_id')
      if (error) {
        console.error('[dar] handover conditional save failed', { detachmentId: args.detachmentId, error })
        return { error: userFacingDbError(error, SAVE_FAILED) }
      }
      if (!data || data.length === 0) {
        if (expected.length === 0) {
          // No row existed yet and the checked original was blank — insert fresh.
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const { error: insErr } = await (supabase as any).from('dar_handover_notes').insert({
            detachment_id: args.detachmentId, work_date: args.workDate, shift: args.shift,
            notes: trimmed, supervisor_id: access.employeeId,
          })
          if (insErr) {
            if ((insErr as { code?: string }).code === '23505') return { ...SUPERSEDED }
            console.error('[dar] handover conditional insert failed', { detachmentId: args.detachmentId, error: insErr })
            return { error: userFacingDbError(insErr, SAVE_FAILED) }
          }
        } else {
          return { ...SUPERSEDED }
        }
      }
    }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.dar.handover_save,
    actor: { id: access.userId },
    resourceId: args.detachmentId,
    metadata: { work_date: args.workDate, shift: args.shift, role: access.role, length: trimmed.length, ...(args.expectedNotes !== undefined ? { conditional: true } : {}) },
  }).catch(() => {})
  return { ok: true }
}
