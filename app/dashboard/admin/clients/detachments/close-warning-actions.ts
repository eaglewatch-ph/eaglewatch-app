'use server'

// The read behind the warning shown before a store is terminated (components/admin/clients/CloseStoreWarning.tsx).

import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { withRateLimit } from '@/lib/rate-limit/wrap'
import { chunkIds, selectAllInChunks } from '@/lib/supabase/chunked-in'
import { D3_ON_DUTY_STATUSES, INCOMING_STATUS, staffCounts, type StaffRow } from '@/lib/staffing/on-duty'
import { validateTerminationDate } from '@/lib/detachments/termination'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { isUuid } from '@/lib/uuid'
import { parseDetachmentFilter } from '@/lib/detachments/filter'
import type { BulkSelection } from '@/components/admin/queue-page/bulk-selection'
import { resolveDetachmentRows } from './bulk-resolve'
import type { CloseStoreActivity } from '@/lib/detachments/close-warning'

type Filing = { id: string; guard_id: string; submitted_at: string }

// Gated like the terminate actions themselves (updateDetachmentStatus): admin tier plus edit on the clients section.
// `stores` is the dialog's own selection: picked ids, or (bulk "select all matching") the filter minus exclusions, resolved like
// the bulk write does.
export const getCloseStoreActivity = withRateLimit(null, async (
  _user: { id: string },
  input: { stores: BulkSelection; endDate: string },
): Promise<{ ok: true; data: CloseStoreActivity; storeCount: number } | { ok: false }> => {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { ok: false }
  const today = getRequestTodayPHT()
  if (validateTerminationDate(input.endDate, { today })) return { ok: false }

  try {
    const client = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const supabase = client as any
    const { stores } = input
    const excluded = new Set(stores.mode === 'filter' ? stores.excludedIds : [])
    const ids = stores.mode === 'ids'
      ? [...new Set(stores.ids)]
      : (await resolveDetachmentRows(client, parseDetachmentFilter(stores.filter))).map((r) => r.id).filter((id) => !excluded.has(id))
    if (!ids.every(isUuid)) return { ok: false }
    const since = phtDayBoundsUtc(addDaysPHT(today, -1)).gteUtc
    const [staffRows, open, starts, after] = await Promise.all([
      selectAllInChunks<StaffRow>(ids, (chunk) => supabase
        .from('employees')
        .select('id, detachment_id, employee_type, status')
        .in('detachment_id', chunk)
        .in('employee_type', ['guard', 'supervisor'])
        .in('status', [...D3_ON_DUTY_STATUSES, INCOMING_STATUS])),
      selectAllInChunks<{ id: string; guard_id: string }>(ids, (chunk) => supabase
        .from('dtr_entries')
        .select('id, guard_id')
        .in('detachment_id', chunk)
        .not('time_in', 'is', null)
        .is('time_out', null)
        .in('work_date', [addDaysPHT(today, -1), today])),
      // Where DAR owns a store's hours a sound-off writes no DTR row, so that duty shows only as a Start with no later End.
      selectAllInChunks<Filing>(ids, (chunk) => supabase
        .from('guard_soundoffs')
        .select('id, guard_id, submitted_at')
        .in('detachment_id', chunk)
        .eq('type', 'start')
        .is('deleted_at', null)
        .gte('submitted_at', since)),
      // Months of DTR can sit after an old date: an exact count plus the newest row, never the rows themselves.
      Promise.all(chunkIds(ids).map(async (chunk) => {
        const { data, count, error } = await supabase
          .from('dtr_entries')
          .select('work_date', { count: 'exact' })
          .in('detachment_id', chunk)
          .eq('status', 'present')
          .gt('work_date', input.endDate)
          .order('work_date', { ascending: false })
          .limit(1)
        if (error) throw error
        return { count: (count ?? 0) as number, latest: ((data ?? []) as { work_date: string }[])[0]?.work_date ?? null }
      })),
    ])
    // The End may name any store, so these are read by guard, not by store.
    const ends = await selectAllInChunks<Filing>([...new Set(starts.map((r) => r.guard_id))], (chunk) => supabase
      .from('guard_soundoffs')
      .select('id, guard_id, submitted_at')
      .in('guard_id', chunk)
      .eq('type', 'end')
      .is('deleted_at', null)
      .gte('submitted_at', since))
    const stillOpen = starts.filter((s) => !ends.some((e) => e.guard_id === s.guard_id && Date.parse(e.submitted_at) > Date.parse(s.submitted_at)))
    // No overdue ids: a guard with an overdue movement still belongs to the store here.
    const staff = staffCounts(staffRows, { overdueIds: new Set(), mainOfficeId: null })
    return {
      ok: true,
      storeCount: ids.length,
      data: {
        assigned: staff.onDuty,
        incoming: staff.incoming,
        onDutyNow: new Set([...open, ...stillOpen].map((r) => r.guard_id)).size,
        dutyAfter: after.reduce((sum, c) => sum + c.count, 0),
        latestDutyAfter: after.map((c) => c.latest).filter((d): d is string => d !== null).sort().at(-1) ?? null,
      },
    }
  } catch (e) {
    console.error('[close-store-warning] read failed', e)
    return { ok: false }
  }
})
