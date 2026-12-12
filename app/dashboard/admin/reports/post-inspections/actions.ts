'use server'

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { writeFailure, thrownFailure } from '@/lib/supabase/action-failure'
import type { InspectionShift } from '@/lib/post-inspections/types'

// `stale: true` marks the optimistic-concurrency conflict (the row's updated_at moved): nothing was
// written, but the client's token is stale, so it repaints once on the flag (never on the message).
// `uncertain: true` (replaceRoundWindows only): the replace may have COMMITTED with only the response lost, so the
// client repaints once on the flag.
type Result = { ok?: true; error?: string; stale?: true; rev?: number; uncertain?: true }

// No revalidatePath in the config, quadrant, assignment and round-window writes: GeneralCard,
// QuadrantBoard, AssignmentsEditor and RoundWindowsEditor safe-refresh (useSafeRefresh) on success and on every
// path where a write may have landed (one render per click). createInspectionConfig keeps its
// revalidate: it redirects, so there is no refreshing caller.
const INDEX_PATH = '/dashboard/admin/reports/post-inspections'
const settingsPath = (detachmentId: string) => `${INDEX_PATH}/${detachmentId}`

async function gate(): Promise<{ error?: string }> {
  await requireAdmin()
  const edit = await requireSectionEdit('post-inspections')
  if (!edit.ok) return { error: edit.error }
  return {}
}

function fail(e: unknown, fallback: string): Result {
  const err = e as { digest?: string; message?: string }
  if (err?.digest?.startsWith('NEXT_REDIRECT')) throw e
  return { error: err?.message ?? fallback }
}

// ── Config ───────────────────────────────────────────────────────────

/** Index page "add detachment": create the config row (disabled) and land on
 *  its settings page. Idempotent — an existing config just redirects. */
export async function createInspectionConfig(detachmentId: string): Promise<Result> {
  let target: string | null = null
  try {
    const g = await gate()
    if (g.error) return { error: g.error }
    if (!detachmentId) return { error: 'Pick a detachment first.' }
    const supabase = await createClient()
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { data: existing } = await (supabase as any).from('inspection_configs')
      .select('id').eq('detachment_id', detachmentId).maybeSingle()
    if (!existing) {
      /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
      const { data: inserted, error } = await (supabase as any).from('inspection_configs')
        .insert({ detachment_id: detachmentId, enabled: false })
        .select('id').single()
      if (error) return { error: error.message }
      void logAuditEvent({
        action: AUDIT_ACTIONS.post_inspections.config_change,
        resourceType: 'inspection_configs',
        resourceId: inserted.id,
        metadata: { action: 'create', detachment_id: detachmentId },
      }).catch(() => {})
      revalidatePath(INDEX_PATH)
    }
    target = settingsPath(detachmentId)
  } catch (e: unknown) {
    return fail(e, 'Failed to set up inspections for this detachment')
  }
  redirect(target)
}

export async function updateInspectionConfig(
  configId: string,
  patch: {
    enabled?: boolean
    target_pct?: number
    distance_threshold_m?: number
    backfill_min_count?: number
    backfill_window_min?: number
    backfill_near_end_min?: number
  },
  expectedUpdatedAt: string,
): Promise<Result> {
  try {
    const g = await gate()
    if (g.error) return { error: g.error }
    if (patch.target_pct !== undefined && (patch.target_pct < 1 || patch.target_pct > 100)) {
      return { error: 'Target must be between 1 and 100.' }
    }
    // Detector thresholds: positive integers with sane upper bounds.
    const posInt = (n: number, max: number) => Number.isInteger(n) && n >= 1 && n <= max
    if (patch.distance_threshold_m !== undefined && !posInt(patch.distance_threshold_m, 100000)) {
      return { error: 'Distance threshold must be a whole number of metres (1–100000).' }
    }
    if (patch.backfill_min_count !== undefined && !posInt(patch.backfill_min_count, 100)) {
      return { error: 'Backfill minimum count must be a whole number (1–100).' }
    }
    if (patch.backfill_window_min !== undefined && !posInt(patch.backfill_window_min, 720)) {
      return { error: 'Backfill window must be a whole number of minutes (1–720).' }
    }
    if (patch.backfill_near_end_min !== undefined && !posInt(patch.backfill_near_end_min, 720)) {
      return { error: 'Backfill near-shift-end window must be a whole number of minutes (1–720).' }
    }
    const supabase = await createClient()
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { data: after, error } = await (supabase as any).from('inspection_configs')
      .update(patch).eq('id', configId).eq('updated_at', expectedUpdatedAt)
      .select('*').single()
    if (error) {
      if (error.code === 'PGRST116') return { error: 'Another admin edited this. Refresh and try again.', stale: true }
      return { error: error.message }
    }
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.config_change,
      resourceType: 'inspection_configs',
      resourceId: configId,
      metadata: { action: 'update', patch, after },
    }).catch(() => {})
    return { ok: true }
  } catch (e: unknown) {
    return fail(e, 'Failed to update settings')
  }
}

// ── Quadrants ────────────────────────────────────────────────────────

export async function createQuadrant(detachmentId: string, name: string): Promise<Result> {
  try {
    const g = await gate()
    if (g.error) return { error: g.error }
    const trimmed = name.trim()
    if (!trimmed) return { error: 'Quadrant name is required.' }
    const supabase = await createClient()
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { data: maxRow } = await (supabase as any).from('inspection_quadrants')
      .select('sort_order').eq('detachment_id', detachmentId)
      .order('sort_order', { ascending: false }).limit(1).maybeSingle()
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { data: inserted, error } = await (supabase as any).from('inspection_quadrants')
      .insert({ detachment_id: detachmentId, name: trimmed, sort_order: (maxRow?.sort_order ?? 0) + 10 })
      .select('id').single()
    if (error) {
      if (error.code === '23505') return { error: `A quadrant named "${trimmed}" already exists.` }
      return { error: error.message }
    }
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.quadrant_change,
      resourceType: 'inspection_quadrants',
      resourceId: inserted.id,
      metadata: { action: 'create', detachment_id: detachmentId, name: trimmed },
    }).catch(() => {})
    return { ok: true }
  } catch (e: unknown) {
    return fail(e, 'Failed to create quadrant')
  }
}

export async function renameQuadrant(quadrantId: string, name: string, expectedUpdatedAt: string): Promise<Result> {
  try {
    const g = await gate()
    if (g.error) return { error: g.error }
    const trimmed = name.trim()
    if (!trimmed) return { error: 'Quadrant name is required.' }
    const supabase = await createClient()
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { data: after, error } = await (supabase as any).from('inspection_quadrants')
      .update({ name: trimmed }).eq('id', quadrantId).eq('updated_at', expectedUpdatedAt)
      .select('*').single()
    if (error) {
      if (error.code === 'PGRST116') return { error: 'Another admin edited this quadrant. Refresh and try again.', stale: true }
      if (error.code === '23505') return { error: `A quadrant named "${trimmed}" already exists.` }
      return { error: error.message }
    }
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.quadrant_change,
      resourceType: 'inspection_quadrants',
      resourceId: quadrantId,
      metadata: { action: 'rename', after },
    }).catch(() => {})
    return { ok: true }
  } catch (e: unknown) {
    return fail(e, 'Failed to rename quadrant')
  }
}

/** Swap sort_order with the neighbour above/below. */
export async function moveQuadrant(quadrantId: string, direction: 'up' | 'down'): Promise<Result> {
  try {
    const g = await gate()
    if (g.error) return { error: g.error }
    const supabase = await createClient()
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { data: row } = await (supabase as any).from('inspection_quadrants')
      .select('id, detachment_id, sort_order').eq('id', quadrantId).maybeSingle()
    if (!row) return { error: 'Quadrant not found' }
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const q = (supabase as any).from('inspection_quadrants')
      .select('id, sort_order').eq('detachment_id', row.detachment_id).limit(1)
    const { data: neighbour } = direction === 'up'
      ? await q.lt('sort_order', row.sort_order).order('sort_order', { ascending: false }).maybeSingle()
      : await q.gt('sort_order', row.sort_order).order('sort_order', { ascending: true }).maybeSingle()
    if (!neighbour) return { ok: true } // already at the edge
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const [r1, r2] = await Promise.all([
      (supabase as any).from('inspection_quadrants').update({ sort_order: neighbour.sort_order }).eq('id', row.id),
      (supabase as any).from('inspection_quadrants').update({ sort_order: row.sort_order }).eq('id', neighbour.id),
    ])
    /* eslint-enable @typescript-eslint/no-explicit-any */
    if (r1.error) return { error: r1.error.message }
    if (r2.error) return { error: r2.error.message }
    return { ok: true }
  } catch (e: unknown) {
    return fail(e, 'Failed to reorder quadrant')
  }
}

export async function deleteQuadrant(quadrantId: string): Promise<Result> {
  try {
    const g = await gate()
    if (g.error) return { error: g.error }
    const supabase = await createClient()
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { data: before } = await (supabase as any).from('inspection_quadrants')
      .select('*').eq('id', quadrantId).maybeSingle()
    if (!before) return { error: 'Quadrant not found' }
    // Membership rows cascade. Assignments referencing this quadrant in
    // quadrant_ids keep a dangling id (uuid[] has no FK) — scrub them.
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { error } = await (supabase as any).from('inspection_quadrants').delete().eq('id', quadrantId)
    if (error) return { error: error.message }
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { data: stale } = await (supabase as any).from('inspection_assignments')
      .select('id, quadrant_ids').eq('detachment_id', before.detachment_id)
      .contains('quadrant_ids', [quadrantId])
    // Dangling quadrant ids in assignments are benign (coveredPostIds ignores
    // unknown ids; the UI renders '?'), but track scrub failures for the audit.
    let scrubFailures = 0
    for (const a of stale ?? []) {
      /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
      const { error: scrubError } = await (supabase as any).from('inspection_assignments')
        .update({ quadrant_ids: (a.quadrant_ids as string[]).filter((q) => q !== quadrantId) })
        .eq('id', a.id)
      if (scrubError) scrubFailures++
    }
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.quadrant_change,
      resourceType: 'inspection_quadrants',
      resourceId: quadrantId,
      metadata: { action: 'delete', before, scrubbed_assignments: (stale ?? []).length, scrub_failures: scrubFailures },
    }).catch(() => {})
    return { ok: true }
  } catch (e: unknown) {
    return fail(e, 'Failed to delete quadrant')
  }
}

export async function addPostToQuadrant(quadrantId: string, postId: string): Promise<Result> {
  try {
    const g = await gate()
    if (g.error) return { error: g.error }
    const supabase = await createClient()
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { data: quadrant } = await (supabase as any).from('inspection_quadrants')
      .select('detachment_id').eq('id', quadrantId).maybeSingle()
    if (!quadrant) return { error: 'Quadrant not found' }
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { data: post } = await (supabase as any).from('detachment_posts')
      .select('detachment_id').eq('id', postId).maybeSingle()
    if (!post || post.detachment_id !== quadrant.detachment_id) {
      return { error: 'Post does not belong to this detachment.' }
    }
    // A post belongs to at most one quadrant (UNIQUE post_id): move = upsert.
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { error } = await (supabase as any).from('inspection_quadrant_posts')
      .upsert({ quadrant_id: quadrantId, post_id: postId }, { onConflict: 'post_id' })
    if (error) return { error: error.message }
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.quadrant_change,
      resourceType: 'inspection_quadrant_posts',
      resourceId: postId,
      metadata: { action: 'assign_post', quadrant_id: quadrantId, post_id: postId },
    }).catch(() => {})
    return { ok: true }
  } catch (e: unknown) {
    return fail(e, 'Failed to assign post')
  }
}

export async function removePostFromQuadrant(postId: string, detachmentId: string): Promise<Result> {
  try {
    const g = await gate()
    if (g.error) return { error: g.error }
    const supabase = await createClient()
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { error } = await (supabase as any).from('inspection_quadrant_posts')
      .delete().eq('post_id', postId)
    if (error) return { error: error.message }
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.quadrant_change,
      resourceType: 'inspection_quadrant_posts',
      resourceId: postId,
      metadata: { action: 'unassign_post', post_id: postId },
    }).catch(() => {})
    return { ok: true }
  } catch (e: unknown) {
    return fail(e, 'Failed to remove post')
  }
}

// ── Assignments ──────────────────────────────────────────────────────

export type AssignmentInput = {
  detachmentId: string
  supervisoryPostId: string
  shift: InspectionShift
  coversAll: boolean
  quadrantIds: string[]
  roundsPerShift: number
  requiredChecksPerShift: number
}

function validateAssignment(input: AssignmentInput): string | null {
  if (!input.supervisoryPostId) return 'Pick the supervisory post.'
  if (input.shift !== 'DS' && input.shift !== 'NS') return 'Shift must be DS or NS.'
  if (!input.coversAll && input.quadrantIds.length === 0) return 'Pick at least one quadrant, or set coverage to All.'
  if (!Number.isInteger(input.roundsPerShift) || input.roundsPerShift < 1 || input.roundsPerShift > 24) {
    return 'Rounds per shift must be between 1 and 24.'
  }
  if (!Number.isInteger(input.requiredChecksPerShift) || input.requiredChecksPerShift < 0 || input.requiredChecksPerShift > 500) {
    return 'Required checks must be between 0 and 500.'
  }
  return null
}

export async function createAssignment(input: AssignmentInput): Promise<Result> {
  try {
    const g = await gate()
    if (g.error) return { error: g.error }
    const invalid = validateAssignment(input)
    if (invalid) return { error: invalid }
    const supabase = await createClient()
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { data: inserted, error } = await (supabase as any).from('inspection_assignments')
      .insert({
        detachment_id: input.detachmentId,
        supervisory_post_id: input.supervisoryPostId,
        shift: input.shift,
        covers_all: input.coversAll,
        quadrant_ids: input.coversAll ? [] : input.quadrantIds,
        rounds_per_shift: input.roundsPerShift,
        required_checks_per_shift: input.requiredChecksPerShift,
        is_active: true,
      }).select('id').single()
    if (error) {
      if (error.code === '23505') return { error: 'That post already has an assignment for this shift.' }
      return { error: error.message }
    }
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.assignment_change,
      resourceType: 'inspection_assignments',
      resourceId: inserted.id,
      metadata: { action: 'create', after: input },
    }).catch(() => {})
    return { ok: true }
  } catch (e: unknown) {
    return fail(e, 'Failed to create assignment')
  }
}

export async function updateAssignment(
  assignmentId: string,
  patch: Partial<Omit<AssignmentInput, 'detachmentId'>> & { isActive?: boolean },
  expectedUpdatedAt: string,
): Promise<Result> {
  try {
    const g = await gate()
    if (g.error) return { error: g.error }
    const dbPatch: Record<string, unknown> = {}
    if (patch.supervisoryPostId !== undefined) dbPatch.supervisory_post_id = patch.supervisoryPostId
    if (patch.shift !== undefined) dbPatch.shift = patch.shift
    if (patch.coversAll !== undefined) dbPatch.covers_all = patch.coversAll
    if (patch.quadrantIds !== undefined) dbPatch.quadrant_ids = patch.quadrantIds
    if (patch.roundsPerShift !== undefined) dbPatch.rounds_per_shift = patch.roundsPerShift
    if (patch.requiredChecksPerShift !== undefined) dbPatch.required_checks_per_shift = patch.requiredChecksPerShift
    if (patch.isActive !== undefined) dbPatch.is_active = patch.isActive
    if (patch.coversAll === true) dbPatch.quadrant_ids = []
    if (Object.keys(dbPatch).length === 0) return { ok: true }
    if (dbPatch.rounds_per_shift !== undefined) {
      const r = dbPatch.rounds_per_shift as number
      if (!Number.isInteger(r) || r < 1 || r > 24) return { error: 'Rounds per shift must be between 1 and 24.' }
    }
    if (dbPatch.required_checks_per_shift !== undefined) {
      const r = dbPatch.required_checks_per_shift as number
      if (!Number.isInteger(r) || r < 0 || r > 500) return { error: 'Required checks must be between 0 and 500.' }
    }
    if (dbPatch.covers_all === false && Array.isArray(dbPatch.quadrant_ids) && dbPatch.quadrant_ids.length === 0) {
      return { error: 'Pick at least one quadrant, or set coverage to All.' }
    }
    const supabase = await createClient()
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { data: after, error } = await (supabase as any).from('inspection_assignments')
      .update(dbPatch).eq('id', assignmentId).eq('updated_at', expectedUpdatedAt)
      .select('*').single()
    if (error) {
      if (error.code === 'PGRST116') return { error: 'Another admin edited this assignment. Refresh and try again.', stale: true }
      if (error.code === '23505') return { error: 'That post already has an assignment for this shift.' }
      return { error: error.message }
    }
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.assignment_change,
      resourceType: 'inspection_assignments',
      resourceId: assignmentId,
      metadata: { action: 'update', patch: dbPatch, after },
    }).catch(() => {})
    return { ok: true }
  } catch (e: unknown) {
    return fail(e, 'Failed to update assignment')
  }
}

export async function deleteAssignment(assignmentId: string): Promise<Result> {
  try {
    const g = await gate()
    if (g.error) return { error: g.error }
    const supabase = await createClient()
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { data: before } = await (supabase as any).from('inspection_assignments')
      .select('*').eq('id', assignmentId).maybeSingle()
    if (!before) return { error: 'Assignment not found' }
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { error } = await (supabase as any).from('inspection_assignments').delete().eq('id', assignmentId)
    if (error) return { error: error.message }
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.assignment_change,
      resourceType: 'inspection_assignments',
      resourceId: assignmentId,
      metadata: { action: 'delete', before },
    }).catch(() => {})
    return { ok: true }
  } catch (e: unknown) {
    return fail(e, 'Failed to delete assignment')
  }
}

// ── Round windows ────────────────────────────────────────────────────

export type RoundWindowInput = { round_no: number; start_time: string; end_time: string }

/** Replace the full window set for one detachment+shift (the editor edits a
 *  shift's rows as a set — simpler than row-level diffing). */
export async function replaceRoundWindows(
  detachmentId: string,
  shift: InspectionShift,
  windows: RoundWindowInput[],
  expectedRev: number,
): Promise<Result> {
  // `wrote` is set immediately before the RPC is issued: an exception after that point may follow a committed
  // replace (response lost), so it is reported uncertain; one before it wrote nothing.
  let wrote = false
  try {
    const g = await gate()
    if (g.error) return { error: g.error }
    if (shift !== 'DS' && shift !== 'NS') return { error: 'Shift must be DS or NS.' }
    if (!Number.isSafeInteger(expectedRev) || expectedRev < 0) return { error: 'Reload the page and try again.' }
    const seen = new Set<number>()
    for (const w of windows) {
      if (!Number.isInteger(w.round_no) || w.round_no < 1 || w.round_no > 24) {
        return { error: 'Round numbers must be between 1 and 24.' }
      }
      if (seen.has(w.round_no)) return { error: `Round ${w.round_no} appears twice.` }
      seen.add(w.round_no)
      if (!/^\d{2}:\d{2}(:\d{2})?$/.test(w.start_time) || !/^\d{2}:\d{2}(:\d{2})?$/.test(w.end_time)) {
        return { error: `Round ${w.round_no}: enter both start and end times.` }
      }
    }
    const supabase = await createClient()
    wrote = true
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { data, error, status } = await (supabase as any).rpc('replace_inspection_round_windows', {
      p_detachment_id: detachmentId,
      p_shift: shift,
      p_windows: windows.map((w) => ({
        round_no: w.round_no, start_time: w.start_time, end_time: w.end_time,
      })),
      p_expected_rev: expectedRev,
    })
    if (error) {
      // Mapped by SQLSTATE, never by message text. EWT01 = round_windows_rev moved since the editor loaded.
      if (error.code === 'EWT01') {
        return { error: 'Another admin edited these round windows. Your view has been refreshed — check and save again.', stale: true }
      }
      if (error.code === 'P0002') return { error: 'Save the General settings for this detachment first, then add round windows.' }
      // Anything else: a definite refusal is redacted to a fixed sentence (a deliberate P0001 / EWTnn / SGnnn keeps its
      // text); a status-0 / code-less / connection-class error may follow a COMMITTED replace → uncertain.
      return writeFailure(error, status, { verb: 'Save', done: 'saved', refused: 'Could not save the round windows — try again.' })
    }
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.round_window_change,
      resourceType: 'inspection_round_windows',
      resourceId: detachmentId,
      metadata: { action: 'replace', shift, windows },
    }).catch(() => {})
    // The RPC returns the NEW round_windows_rev (a bigint). The editor sends it on the same admin's next save,
    // which can land before the refresh brings the new rev down as a prop.
    const newRev = data == null ? Number.NaN : Number(data)
    return Number.isSafeInteger(newRev) ? { ok: true, rev: newRev } : { ok: true }
  } catch (e: unknown) {
    return thrownFailure(e, { verb: 'Save', done: 'saved', wrote })
  }
}
