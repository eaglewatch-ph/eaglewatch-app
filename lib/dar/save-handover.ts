'use server'
// lib/dar/save-handover.ts
//
// Per-shift handover notes for the DC portal. Mirrors the admin form's
// handover panel but the supervisor-side save uses requireSupervisorCoverageOrAdmin
// so covering supervisors can also leave handover notes during their window.

import { createClient } from '@/lib/supabase/server'
import { requireSupervisorCoverageOrAdmin } from '@/lib/dar-scope'
import { writeHandoverNote } from '@/lib/dar/handover-write'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'

export type SaveHandoverInput = {
  detachmentId: string
  workDate: string
  shift: 'DS' | 'NS'
  notes: string
  /** Present only for the filing-time accepted-suggestion write (spec
   *  §17.5.3): the note's text AS IT WAS when the filing check ran. The write
   *  is applied only if the stored note still equals this, trimmed. Absent =
   *  the unconditional autosave, byte-identical to before. */
  expectedNotes?: string
}

type Result = { ok: true } | { error: string; superseded?: true }

export async function saveHandoverNote(input: SaveHandoverInput): Promise<Result> {
  try {
    const access = await requireSupervisorCoverageOrAdmin(input.detachmentId, input.workDate)

    // This is a DEBOUNCED AUTOSAVE (SupervisorHandoverPanel, 4s debounce +
    // blur), the same shape as the DAR card save that ran unbounded for six
    // days on 2026-09-04. Gated at the cheapest point that still has an
    // identity: before any DB work, so a client stuck in a save loop is turned
    // away without touching dar_handover_notes.
    const limit = await gate('dar_handover_save', `user:${access.userId}`, {
      userId: access.userId,
      resourceType: 'dar_handover_notes',
      resourceId: `${input.detachmentId}:${input.workDate}:${input.shift}`,
    })
    if (!limit.allowed) return { error: rateLimitError(limit, 'dar_handover_save').message }

    const supabase = await createClient()

    return await writeHandoverNote({
      supabase, access,
      detachmentId: input.detachmentId, workDate: input.workDate, shift: input.shift,
      notes: input.notes, expectedNotes: input.expectedNotes,
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e
    return { error: e?.message ?? 'Failed to save handover note' }
  }
}
