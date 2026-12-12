'use server';

import { createClient } from '@/lib/supabase/server';
import { getAdminContext } from '@/lib/auth';
import { requireSectionEdit } from '@/lib/admin-rbac/require';
import { periodLockState, periodLockMessage } from '@/lib/dtr-scope';
import { revalidatePath } from 'next/cache';
import { EMPLOYEE_ASSIGNABLE_STATUSES } from '@/lib/employee-statuses';
import { addDaysPHT } from '@/lib/datetime/pht';
import { withDeadlockRetry, DEADLOCK_BUSY_TEXT } from '@/lib/dar/db-error';

export async function carryOverFromYesterday(
  detachmentId: string,
  workDate: string,
): Promise<{ ok: true; count: number } | { error: string }> {
  try {
    // getAdminContext() is the role-check; requireSectionEdit is the
    // CLASSIFICATION axis on top of it. Neither is sufficient alone —
    // requireSectionEdit returns { ok: true } for every non-admin, and an
    // admin whose classification is read-only would otherwise still pass
    // getAdminContext(). Key is 'manhour' — the only caller sits under
    // /dashboard/admin/manhour/dar/[detachment_id]/[date].
    await getAdminContext();
    const gate = await requireSectionEdit('manhour');
    if (!gate.ok) return { error: gate.error };
    const supabase = await createClient();

    // Period-lock check per CLAUDE.md invariant #8.
    const lock = await periodLockState(supabase, detachmentId, workDate);
    if (lock === 'closed') return { error: 'Cannot carry over into a closed payroll period.' };
    const lockError = periodLockMessage(lock);
    if (lockError) return { error: lockError };

    // Compute yesterday in PHT-ish terms (same noon-UTC trick used elsewhere).
    const yesterday = addDaysPHT(workDate, -1);

    // 1. Verify today has no existing entries (don't clobber WIP)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: existing } = await (supabase as any)
      .from('dar_entries')
      .select('id')
      .eq('detachment_id', detachmentId)
      .eq('work_date', workDate)
      .limit(1);
    if ((existing ?? []).length > 0) {
      return { error: 'Today already has DAR entries — carry-over would clobber them.' };
    }

    // 2. Load yesterday's SUBMITTED rows + the guard's current status
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: yesterdayRows } = await (supabase as any)
      .from('dar_entries')
      .select('post_id, shift, guard_id, status_code, time_in, time_out, employees!guard_id(status)')
      .eq('detachment_id', detachmentId)
      .eq('work_date', yesterday)
      .in('draft_or_submitted', ['submitted', 'amended']);

    if ((yesterdayRows ?? []).length === 0) {
      return { error: 'No submitted DAR for yesterday.' };
    }

    // 3. Build today's rows. Skip rows for inactive guards entirely —
    //    status_code is NOT NULL in the schema, and blanking it would
    //    violate the constraint. Skipped rows surface as empty post×shift
    //    slots that the DC can fill manually.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const newRows = ((yesterdayRows ?? []) as any[])
      .filter((r) => {
        const guardActive = r.employees?.status
          && (EMPLOYEE_ASSIGNABLE_STATUSES as readonly string[]).includes(r.employees.status);
        return guardActive;
      })
      .map((r) => ({
        detachment_id: detachmentId,
        work_date: workDate,
        post_id: r.post_id,
        shift: r.shift,
        guard_id: r.guard_id,
        status_code: r.status_code,
        time_in: r.time_in,
        time_out: r.time_out,
        draft_or_submitted: 'draft',
        carried_from_yesterday: true,
      }));

    // 4. Upsert with ON CONFLICT DO NOTHING via the new unique index. If a
    //    concurrent carry-over already inserted some rows, this silently skips
    //    them rather than failing the whole batch.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    //    One request, so a deadlock (40P01) rolls it back whole and the upsert is repeated safely.
    const { error, count: insertedCount } = await withDeadlockRetry(async () => await (supabase as any)
      .from('dar_entries')
      .upsert(newRows, {
        onConflict: 'detachment_id,work_date,post_id,shift',
        ignoreDuplicates: true,
        count: 'exact',
      }), { label: 'dar-carry-over', deadlockOnly: true });

    if (error) return { error: error.code === '40P01' ? DEADLOCK_BUSY_TEXT : error.message };
    const actualCount = insertedCount ?? newRows.length;

    revalidatePath(`/dashboard/admin/manhour/dar/${detachmentId}/${workDate}`);
    return { ok: true, count: actualCount };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: e?.message ?? 'Carry-over failed' };
  }
}
