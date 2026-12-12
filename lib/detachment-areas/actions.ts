'use server';

// Canonical server actions for detachment-area CRUD + area-lead. Areas are
// physically the inspection_quadrants table; area leads are derived from
// inspection_assignments (see lib/detachment-areas/area-leads.ts).
//
// The ONLY caller is the DAR "Manage areas" drawer
// (app/dashboard/admin/manhour/dar/[detachment_id]/[date]/ManageAreasDrawer.tsx).
// The post-inspections settings page has its own local quadrant actions
// (app/dashboard/admin/reports/post-inspections/actions.ts) — the unification
// an earlier version of this comment described never happened.
//
// AUTHZ: requireAdmin() proves the admin *tier* but is classification-BLIND —
// an admin holding a `write` restriction is still isAdmin, so it alone admits a
// write the matrix denies (the mirror-image trap in CLAUDE.md). Pair it with
// requireSectionEdit. The key is 'manhour' because the classification axis keys
// on the section the CALLING PAGE lives under, not the table being written (the
// #890 ruling): every caller sits under /dashboard/admin/manhour/dar/..., which
// sectionKeyForPath resolves to 'manhour'. Note the sibling Posts block in the
// same drawer correctly carries 'clients' — two keys in one drawer is correct,
// don't "fix" either to match the other.

import { revalidatePath } from 'next/cache';
import { requireAdmin } from '@/lib/auth';
import { requireSectionEdit } from '@/lib/admin-rbac/require';
import { createClient } from '@/lib/supabase/server';
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log';
import { writeFailure, thrownFailure } from '@/lib/supabase/action-failure';
import { planSetAreaLead } from './lead-plan';
import type { LeadAssignmentRow } from './lead-plan';

// `uncertain: true` = the write may have landed (response lost / thrown after the write was issued): the caller
// repaints once. deleteArea revalidates only on success, so on this path the client's refresh is the only repaint.
type Result = { ok?: true; error?: string; uncertain?: true };

const settingsPath = (detachmentId: string) => `/dashboard/admin/reports/post-inspections/${detachmentId}`;

// Every area action's catch. Rethrows NEXT_REDIRECT, maps a thrown gate denial to the permission sentence, and
// otherwise returns the fixed `<Verb> failed — …` sentence — NEVER err.message (a raw exception reached the toast
// through this helper before). `wrote` is passed only by actions whose caller repaints on `uncertain` (deleteArea);
// the siblings' `run()` handler ignores it, so they report the plain failure sentence.
function fail(e: unknown, verb: string, done: string, wrote = false): Result {
  return thrownFailure(e, { verb, done, wrote });
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export async function createArea(detachmentId: string, name: string, color?: string | null): Promise<Result> {
  try {
    await requireAdmin();
    const gate = await requireSectionEdit('manhour');
    if (!gate.ok) return { error: gate.error };
    const trimmed = name.trim();
    if (!trimmed) return { error: 'Area name is required.' };
    if (color !== undefined && color !== null && !HEX_COLOR_RE.test(color)) {
      return { error: 'Enter a 6-digit hex colour like #2563eb.' };
    }
    const supabase = await createClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: maxRow } = await (supabase as any).from('inspection_quadrants')
      .select('sort_order').eq('detachment_id', detachmentId)
      .order('sort_order', { ascending: false }).limit(1).maybeSingle();
    const insertPayload: Record<string, unknown> = {
      detachment_id: detachmentId,
      name: trimmed,
      sort_order: (maxRow?.sort_order ?? 0) + 10,
    };
    if (color !== undefined) insertPayload.color = color;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: inserted, error } = await (supabase as any).from('inspection_quadrants')
      .insert(insertPayload)
      .select('id').single();
    if (error) {
      if (error.code === '23505') return { error: `An area named "${trimmed}" already exists.` };
      return { error: error.message };
    }
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.quadrant_change,
      resourceType: 'inspection_quadrants',
      resourceId: inserted.id,
      metadata: { action: 'create', detachment_id: detachmentId, name: trimmed, color: color ?? null },
    }).catch(() => {});
    revalidatePath(settingsPath(detachmentId));
    return { ok: true };
  } catch (e: unknown) {
    return fail(e, 'Create', 'created');
  }
}

export async function renameArea(areaId: string, name: string, expectedUpdatedAt: string): Promise<Result> {
  try {
    await requireAdmin();
    const gate = await requireSectionEdit('manhour');
    if (!gate.ok) return { error: gate.error };
    const trimmed = name.trim();
    if (!trimmed) return { error: 'Area name is required.' };
    const supabase = await createClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: after, error } = await (supabase as any).from('inspection_quadrants')
      .update({ name: trimmed }).eq('id', areaId).eq('updated_at', expectedUpdatedAt)
      .select('*').single();
    if (error) {
      if (error.code === 'PGRST116') return { error: 'Another admin edited this area. Refresh and try again.' };
      if (error.code === '23505') return { error: `An area named "${trimmed}" already exists.` };
      return { error: error.message };
    }
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.quadrant_change,
      resourceType: 'inspection_quadrants',
      resourceId: areaId,
      metadata: { action: 'rename', after },
    }).catch(() => {});
    revalidatePath(settingsPath(after.detachment_id));
    return { ok: true };
  } catch (e: unknown) {
    return fail(e, 'Rename', 'renamed');
  }
}

export async function recolorArea(areaId: string, color: string | null, expectedUpdatedAt: string): Promise<Result> {
  try {
    await requireAdmin();
    const gate = await requireSectionEdit('manhour');
    if (!gate.ok) return { error: gate.error };
    if (color !== null && !HEX_COLOR_RE.test(color)) {
      return { error: 'Enter a 6-digit hex colour like #2563eb.' };
    }
    const supabase = await createClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: after, error } = await (supabase as any).from('inspection_quadrants')
      .update({ color }).eq('id', areaId).eq('updated_at', expectedUpdatedAt)
      .select('*').single();
    if (error) {
      if (error.code === 'PGRST116') return { error: 'Another admin edited this area. Refresh and try again.' };
      return { error: error.message };
    }
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.quadrant_change,
      resourceType: 'inspection_quadrants',
      resourceId: areaId,
      metadata: { action: 'recolor', after },
    }).catch(() => {});
    revalidatePath(settingsPath(after.detachment_id));
    return { ok: true };
  } catch (e: unknown) {
    return fail(e, 'Recolor', 'recolored');
  }
}

/** Swap sort_order with the neighbour above/below. */
export async function moveArea(areaId: string, direction: 'up' | 'down'): Promise<Result> {
  try {
    await requireAdmin();
    const gate = await requireSectionEdit('manhour');
    if (!gate.ok) return { error: gate.error };
    const supabase = await createClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: row } = await (supabase as any).from('inspection_quadrants')
      .select('id, detachment_id, sort_order').eq('id', areaId).maybeSingle();
    if (!row) return { error: 'Area not found' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const q = (supabase as any).from('inspection_quadrants')
      .select('id, sort_order').eq('detachment_id', row.detachment_id).limit(1);
    const { data: neighbour } = direction === 'up'
      ? await q.lt('sort_order', row.sort_order).order('sort_order', { ascending: false }).maybeSingle()
      : await q.gt('sort_order', row.sort_order).order('sort_order', { ascending: true }).maybeSingle();
    if (!neighbour) return { ok: true }; // already at the edge
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const [r1, r2] = await Promise.all([
      (supabase as any).from('inspection_quadrants').update({ sort_order: neighbour.sort_order }).eq('id', row.id),
      (supabase as any).from('inspection_quadrants').update({ sort_order: row.sort_order }).eq('id', neighbour.id),
    ]);
    /* eslint-enable @typescript-eslint/no-explicit-any */
    if (r1.error) return { error: r1.error.message };
    if (r2.error) return { error: r2.error.message };
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.quadrant_change,
      resourceType: 'inspection_quadrants',
      resourceId: areaId,
      metadata: { action: 'move', direction, detachment_id: row.detachment_id },
    }).catch(() => {});
    revalidatePath(settingsPath(row.detachment_id));
    return { ok: true };
  } catch (e: unknown) {
    return fail(e, 'Reorder', 'reordered');
  }
}

export async function deleteArea(areaId: string): Promise<Result> {
  // `wrote` is set immediately before the delete is issued: an exception after that point may follow a committed
  // delete (response lost, or the scrub/audit threw), so it is reported uncertain.
  let wrote = false;
  try {
    await requireAdmin();
    const gate = await requireSectionEdit('manhour');
    if (!gate.ok) return { error: gate.error };
    const supabase = await createClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: before } = await (supabase as any).from('inspection_quadrants')
      .select('*').eq('id', areaId).maybeSingle();
    if (!before) return { error: 'Area not found' };
    // Membership rows cascade (inspection_quadrant_posts) and detachment_posts.area_id
    // auto-nulls via the FK's ON DELETE SET NULL. Assignments referencing this area in
    // quadrant_ids keep a dangling id (uuid[] has no FK) — scrub them.
    wrote = true;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error, status } = await (supabase as any).from('inspection_quadrants').delete().eq('id', areaId);
    if (error) {
      return writeFailure(error, status, { verb: 'Delete', done: 'deleted', refused: 'Could not delete the area — try again.' });
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: stale } = await (supabase as any).from('inspection_assignments')
      .select('id, quadrant_ids').eq('detachment_id', before.detachment_id)
      .contains('quadrant_ids', [areaId]);
    let scrubFailures = 0;
    for (const a of stale ?? []) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error: scrubError } = await (supabase as any).from('inspection_assignments')
        .update({ quadrant_ids: (a.quadrant_ids as string[]).filter((q) => q !== areaId) })
        .eq('id', a.id);
      if (scrubError) scrubFailures++;
    }
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.quadrant_change,
      resourceType: 'inspection_quadrants',
      resourceId: areaId,
      metadata: { action: 'delete', before, scrubbed_assignments: (stale ?? []).length, scrub_failures: scrubFailures },
    }).catch(() => {});
    revalidatePath(settingsPath(before.detachment_id));
    return { ok: true };
  } catch (e: unknown) {
    return fail(e, 'Delete', 'deleted', wrote);
  }
}

/**
 * Make `supervisoryPostId` the dedicated lead of `areaId` on `shift` (or, when
 * supervisoryPostId is null, clear the dedicated lead). Delegates the write
 * plan to the pure planner in lead-plan.ts, then executes it.
 */
export async function setAreaLead(
  detachmentId: string,
  areaId: string,
  shift: 'DS' | 'NS',
  supervisoryPostId: string | null,
): Promise<Result> {
  try {
    await requireAdmin();
    const gate = await requireSectionEdit('manhour');
    if (!gate.ok) return { error: gate.error };
    const supabase = await createClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: rows, error: fetchError } = await (supabase as any).from('inspection_assignments')
      .select('id, supervisory_post_id, shift, covers_all, quadrant_ids, is_active')
      .eq('detachment_id', detachmentId)
      .eq('shift', shift)
      .eq('is_active', true);
    if (fetchError) return { error: fetchError.message };

    const plan = planSetAreaLead((rows ?? []) as LeadAssignmentRow[], areaId, shift, supervisoryPostId);
    if (plan.error) return { error: plan.error };

    // Apply the plan CREATE-FIRST so the new lead is established before the old
    // one is removed — a mid-sequence failure then never leaves the area
    // leaderless. The create is an UPSERT on the (detachment, post, shift) unique
    // key: because that key allows at most one row total, a `create` only ever
    // fires when the sole conflicting row is INACTIVE (an active row would have
    // surfaced in the fetch above and gone down the updates path instead), so
    // reactivating it as the dedicated single-area lead is exactly the intent and
    // cannot change any active inspection scope. Returning on the first error
    // stops a partial cascade; a retry is convergent (upsert re-no-ops, the
    // remaining updates/deletes re-apply).
    if (plan.create) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error } = await (supabase as any).from('inspection_assignments').upsert({
        detachment_id: detachmentId,
        supervisory_post_id: plan.create.supervisory_post_id,
        shift: plan.create.shift,
        covers_all: false,
        quadrant_ids: plan.create.quadrant_ids,
        is_active: true,
      }, { onConflict: 'detachment_id,supervisory_post_id,shift' });
      if (error) return { error: error.message };
    }
    for (const u of plan.updates) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error } = await (supabase as any).from('inspection_assignments')
        .update({ quadrant_ids: u.quadrant_ids }).eq('id', u.id);
      if (error) return { error: error.message };
    }
    for (const id of plan.deletes) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error } = await (supabase as any).from('inspection_assignments').delete().eq('id', id);
      if (error) return { error: error.message };
    }

    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.assignment_change,
      resourceType: 'inspection_assignments',
      resourceId: detachmentId,
      metadata: { action: 'set_area_lead', detachmentId, areaId, shift, supervisoryPostId, plan },
    }).catch(() => {});
    revalidatePath(settingsPath(detachmentId));
    return { ok: true };
  } catch (e: unknown) {
    return fail(e, 'Set area lead', 'set');
  }
}
