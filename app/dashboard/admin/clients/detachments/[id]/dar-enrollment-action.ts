'use server';

import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { todayPHT } from '@/lib/datetime/pht';
import { getAdminContext } from '@/lib/auth';
import { requireSectionEdit } from '@/lib/admin-rbac/require';
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log';
import { revalidatePath } from 'next/cache';
import { selectAllInChunks } from '@/lib/supabase/chunked-in';

// DAR on makes the DAR the only writer of payroll hours from that day: with no active post, nobody can file it.
const NO_ACTIVE_POSTS_TEXT = 'This site has no active posts yet. Add its posts first, then turn DAR on.';
const POSTS_UNREADABLE_TEXT = "Could not check this site's posts. Try again.";

/** The sentence to refuse with, or null when the site has an active post. A failed count refuses. */
async function activePostsRefusal(client: unknown, detachmentId: string): Promise<string | null> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { count, error } = await (client as any)
    .from('detachment_posts')
    .select('id', { count: 'exact', head: true })
    .eq('detachment_id', detachmentId)
    .eq('is_active', true);
  if (error || typeof count !== 'number') {
    console.error('activePostsRefusal: post count failed', error);
    return POSTS_UNREADABLE_TEXT;
  }
  return count === 0 ? NO_ACTIVE_POSTS_TEXT : null;
}

export async function toggleDarEnrollment(
  detachmentId: string,
  nextValue: boolean,
): Promise<{ ok: true } | { error: string }> {
  try {
    // getAdminContext gates admin role AND returns userId for the audit stamp;
    // requireSectionEdit adds the clients classification axis, which the role
    // check can't see (a read-only-clients admin must not mutate).
    const { userId } = await getAdminContext();
    const gate = await requireSectionEdit('clients');
    if (!gate.ok) return { error: gate.error };
    const supabase = await createClient();

    if (nextValue) {
      const refusal = await activePostsRefusal(supabase, detachmentId);
      if (refusal) return { error: refusal };
    }

    const patch = nextValue
      ? { is_dar_enabled: true,  dar_enabled_at: new Date().toISOString(), dar_enabled_by_user_id: userId }
      : { is_dar_enabled: false };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any)
      .from('detachments')
      .update(patch)
      .eq('id', detachmentId);

    if (error) return { error: error.message };

    void logAuditEvent({
      action: AUDIT_ACTIONS.dar.enrollment_changed,
      resourceType: 'detachments',
      resourceId: detachmentId,
      metadata: { is_dar_enabled: nextValue },
    }).catch(() => {});

    revalidatePath(`/dashboard/admin/clients/detachments/${detachmentId}`);
    return { ok: true };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: e?.message ?? 'Failed to toggle enrollment' };
  }
}

/**
 * Edit the dar_enabled_at "Active since" date for a detachment. Used when
 * the auto-stamped enrollment timestamp doesn't match operational reality
 * (e.g. the client started using DAR a week before someone flipped the
 * toggle). Excludes pre-enrollment days from compliance metrics
 * (dar_dashboard_metrics RPC filters on dar_enabled_at).
 */
export async function setDarEnrolledAt(
  detachmentId: string,
  enabledAtDate: string,
): Promise<{ ok: true } | { error: string }> {
  try {
    const { userId } = await getAdminContext();
    const gate = await requireSectionEdit('clients');
    if (!gate.ok) return { error: gate.error };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(enabledAtDate)) {
      return { error: 'Invalid date — use YYYY-MM-DD.' }
    }
    const supabase = await createClient();
    // Anchor to noon PHT to match the rest of the codebase's PHT convention.
    const isoTimestamp = `${enabledAtDate}T04:00:00.000Z` // 12:00 PHT
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any)
      .from('detachments')
      .update({ dar_enabled_at: isoTimestamp })
      .eq('id', detachmentId)
      .eq('is_dar_enabled', true)
    if (error) return { error: error.message }

    void logAuditEvent({
      action: AUDIT_ACTIONS.dar.enrollment_changed,
      actor: { id: userId },
      resourceType: 'detachments',
      resourceId: detachmentId,
      metadata: { dar_enabled_at: isoTimestamp, edited_active_since: true },
    }).catch(() => {});

    revalidatePath(`/dashboard/admin/clients/detachments/${detachmentId}`);
    return { ok: true }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: e?.message ?? 'Failed to update enrollment date' }
  }
}

/**
 * Start, change or stop the date from which ONLY the DAR fills payroll hours at a site
 * (`detachments.dar_owns_hours_from`; Decision 1). `date = null` is Stop / Cancel start.
 *
 * Why the service role: the DB guard (detachments_dar_hours_guard) refuses this column to
 * every user session by design, so the write goes through the admin client AFTER both
 * gates. The guard stays the backstop for races between the read below and the write:
 *   - an in-effect start can't be moved, only stopped (P0001 "Stop it first");
 *   - Stop closes [from, today] into detachment_dar_hours_history, so today stays DAR-owned
 *     and sound-offs take over from tomorrow;
 *   - a future start can change or be cancelled freely.
 * Every refusal the UI could provoke is checked here first, with a sentence a person can
 * act on; raw DB text never reaches the screen.
 */
export async function setDarOwnsHoursFrom(
  detachmentId: string,
  date: string | null,
): Promise<{ ok: true } | { error: string }> {
  try {
    const { userId } = await getAdminContext();
    const gate = await requireSectionEdit('clients');
    if (!gate.ok) return { error: gate.error };

    if (date !== null && !isRealIsoDate(date)) return { error: 'Invalid date — use YYYY-MM-DD.' };
    // Server actions sit outside the request-now render graph; PHT "today" is read here.
    const today = todayPHT();
    if (date !== null && date < today) {
      return { error: 'Pick today or a later date — past days already have their hours.' };
    }

    // Row scoping: the admin client below bypasses RLS, so first confirm THIS caller can see
    // the row through their own session (the siblings write through the session client and
    // get this for free). Nothing touches the admin client unless they can.
    const session = await createClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: visible, error: visibleError } = await (session as any)
      .from('detachments')
      .select('id')
      .eq('id', detachmentId)
      .maybeSingle();
    if (visibleError) {
      console.error('setDarOwnsHoursFrom: visibility check failed', visibleError);
      return { error: 'Could not load this detachment. Try again.' };
    }
    if (!visible) return { error: 'Detachment not found.' };

    const admin = createAdminClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: current, error: readError } = await (admin as any)
      .from('detachments')
      .select('is_dar_enabled, dar_owns_hours_from')
      .eq('id', detachmentId)
      .maybeSingle();
    if (readError) {
      console.error('setDarOwnsHoursFrom: read failed', readError);
      return { error: 'Could not read the DAR settings. Try again.' };
    }
    if (!current) return { error: 'Detachment not found.' };
    if (current.is_dar_enabled !== true) return { error: 'Turn DAR on for this site first.' };

    const previous: string | null = current.dar_owns_hours_from ?? null;
    if (date !== null && previous !== null && previous <= today) {
      return { error: 'Stop the current DAR hours period first.' };
    }
    if (date !== null) {
      const refusal = await activePostsRefusal(admin, detachmentId);
      if (refusal) return { error: refusal };
    }

    // A new start of today collides with a history row that already covers today (stopped
    // earlier today). Whether today is still owned is decided in SQL, never from the column.
    if (date !== null && date === today) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: owned, error: ownedError } = await (admin as any)
        .rpc('dar_owned_dates', { p_detachment_ids: [detachmentId], p_from: today, p_to: today });
      if (ownedError) {
        console.error('setDarOwnsHoursFrom: dar_owned_dates failed', ownedError);
        return { error: "Could not check today's DAR hours. Try again." };
      }
      if (((owned ?? []) as unknown[]).length > 0) {
        return { error: "Today's hours already come from the DAR — pick tomorrow or later." };
      }
    }

    // Stop with nothing to stop (a stale tab, a double click): nothing changes, nothing to audit.
    if (date === null && previous === null) return { ok: true };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (admin as any)
      .from('detachments')
      .update({ dar_owns_hours_from: date })
      .eq('id', detachmentId)
      .eq('is_dar_enabled', true);
    if (error) {
      console.error('setDarOwnsHoursFrom: update failed', error);
      // P0001 is the guard's own, already-friendly "Stop it first" (a race with another admin).
      if (error.code === 'P0001' && /stop it first/i.test(error.message ?? '')) {
        // raw-db-error-ok: only the guard's own fixed "Stop it first" sentence passes (matched above)
        return { error: error.message };
      }
      return { error: 'Could not save the DAR hours date. Try again.' };
    }

    void logAuditEvent({
      action: AUDIT_ACTIONS.dar.enrollment_changed,
      actor: { id: userId },
      resourceType: 'detachments',
      resourceId: detachmentId,
      metadata: date === null
        ? { dar_owns_hours_from: null, previous, stopped: true }
        : { dar_owns_hours_from: date, previous },
    }).catch(() => {});

    revalidatePath(`/dashboard/admin/clients/detachments/${detachmentId}`);
    return { ok: true };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    console.error('setDarOwnsHoursFrom failed', e);
    // The admin gate's own "Forbidden: …" is safe to show; anything else is not.
    // raw-db-error-ok: only the admin gate's own "Forbidden: …" text passes (prefix checked)
    if (typeof e?.message === 'string' && e.message.startsWith('Forbidden')) return { error: e.message };
    return { error: 'Could not save the DAR hours date. Try again.' };
  }
}

// A real calendar day, not just the right shape ("2026-02-31" must not reach Postgres).
function isRealIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// Bulk variant of toggleDarEnrollment. No type-N gate (reversible action);
// surface count mismatch when RLS silently skips rows. Only rows the UPDATE actually returned are
// counted and audited; the caller compares count + already with its selection to report the skipped rest.
//
// Enrolling only touches rows that are NOT already enrolled: dar_enabled_at is the "Active since"
// date (hand-editable via setDarEnrolledAt, and the compliance RPC counts days from it), so
// restamping an enrolled row with "now" would silently erase its history. `count` is the number
// of rows this call actually changed; `already` the number that were already in the target state
// (enrolled when enrolling, not enrolled when un-enrolling) — the caller can tell "already" apart
// from "skipped by RLS". `noPosts` is the number left un-enrolled because they have no active post.
export async function toggleDarEnrollmentBulk(
  detachmentIds: string[],
  nextValue: boolean,
): Promise<{ ok: true; count: number; already: number; noPosts: number } | { error: string }> {
  try {
    const { userId } = await getAdminContext();
    const gate = await requireSectionEdit('clients');
    if (!gate.ok) return { error: gate.error };
    if (detachmentIds.length === 0) return { error: 'No detachments selected' };
    if (detachmentIds.length > 100) return { error: 'Too many selected (max 100)' };

    const supabase = await createClient();
    const patch = nextValue
      ? { is_dar_enabled: true,  dar_enabled_at: new Date().toISOString(), dar_enabled_by_user_id: userId }
      : { is_dar_enabled: false };

    let toChange = detachmentIds;
    let already = 0;
    {
      // Which of these are already in the target state (RLS-visible rows only). Read first so the
      // counts can say "already"; the update below is ALSO guarded, so a concurrent enrol still can't
      // be restamped between this read and that write, and an already un-enrolled row is not audited.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: enrolled, error: readError } = await (supabase as any)
        .from('detachments')
        .select('id')
        .in('id', detachmentIds)
        .eq('is_dar_enabled', nextValue);
      if (readError) {
        console.error('toggleDarEnrollmentBulk: current-state lookup failed', readError);
        return { error: `Could not check which detachments are already ${nextValue ? 'enrolled' : 'un-enrolled'}. Reload and try again.` };
      }
      const enrolledIds = new Set<string>((enrolled ?? []).map((r: { id: string }) => r.id));
      already = enrolledIds.size;
      toChange = detachmentIds.filter(id => !enrolledIds.has(id));
      if (toChange.length === 0) {
        revalidatePath('/dashboard/admin/manhour/dar');
        return { ok: true, count: 0, already, noPosts: 0 };
      }
    }

    let noPosts = 0;
    if (nextValue) {
      // Paged: 100 sites can hold far more than 1,000 posts, and a capped read would skip sites that have them.
      let withPosts: Set<string>;
      try {
        const posts = await selectAllInChunks<{ detachment_id: string }>(toChange, (chunk) =>
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (supabase as any).from('detachment_posts').select('id, detachment_id').in('detachment_id', chunk).eq('is_active', true),
        );
        withPosts = new Set(posts.map(p => p.detachment_id));
      } catch (e) {
        console.error('toggleDarEnrollmentBulk: post lookup failed', e);
        return { error: POSTS_UNREADABLE_TEXT };
      }
      const eligible = toChange.filter(id => withPosts.has(id));
      noPosts = toChange.length - eligible.length;
      toChange = eligible;
      if (toChange.length === 0) {
        revalidatePath('/dashboard/admin/manhour/dar');
        return { ok: true, count: 0, already, noPosts };
      }
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let query = (supabase as any)
      .from('detachments')
      .update(patch)
      .in('id', toChange);
    query = query.eq('is_dar_enabled', !nextValue);
    // Read the rows back: RLS-hidden ids and ids that lost a race (enrolled between the read and
    // this write) match nothing and raise no error, so only the returned ids were really changed.
    const { data: updated, error } = await query.select('id');

    if (error) return { error: error.message };

    const changedIds: string[] = ((updated ?? []) as { id: string }[]).map(r => r.id);
    for (const id of changedIds) {
      void logAuditEvent({
        action: AUDIT_ACTIONS.dar.enrollment_changed,
        resourceType: 'detachments',
        resourceId: id,
        metadata: { is_dar_enabled: nextValue, bulk: true },
      }).catch(() => {});
    }

    revalidatePath('/dashboard/admin/manhour/dar');
    return { ok: true, count: changedIds.length, already, noPosts };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: e?.message ?? 'Failed to bulk-toggle enrollment' };
  }
}
