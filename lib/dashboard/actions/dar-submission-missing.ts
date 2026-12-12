// lib/dashboard/actions/dar-submission-missing.ts
'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import type { CardData } from '@/lib/dashboard/types'

// "DAR submission missing today" = active detachments that have at least
// one assigned supervisor but no submitted dar_entries row for today's
// PHT date.
//
// Simplification (flagged in commit): we proxy "supervisors expected to
// submit" with "detachments with assigned supervisors" because DAR is
// authored per detachment, not per supervisor. The expected_count then
// reports one missing per detachment (not per supervisor), and the row
// list surfaces one supervisor name per missing detachment for context.
// This matches the plan §H2 fallback definition.
export async function getDarSubmissionMissingData(): Promise<CardData> {
  await requireAdmin()
  const supabase = await createClient()
  const today = getRequestTodayPHT()

  // Two queries in parallel:
  //   1) detachment_supervisors joined to active detachments → gives us
  //      the universe of (detachment, supervisor) pairs expected to be
  //      active today.
  //   2) dar_entries for today with draft_or_submitted in
  //      ('submitted','amended') → tells us which detachments have at
  //      least one submitted DAR row already.
  type SupRow = {
    detachment_id: string
    employee_id: string
    supervisor: { full_name: string } | null
    detachment: { id: string; name: string; status: string } | null
  }
  // Both sides page past PostgREST's 1000-row cap so the set-diff is complete:
  // every (detachment, supervisor) pair vs every detachment that submitted a DAR.
  const [supers, submitted] = await Promise.all([
    fetchAllRows<SupRow>(() => (supabase as any).from('detachment_supervisors')
      .select(`
        detachment_id,
        employee_id,
        supervisor:employees!employee_id(full_name),
        detachment:detachments!detachment_id(id, name, status)
      `)
      .order('id'),
    ).catch((e: any) => { throw new Error(`DAR missing — supervisors fetch failed: ${e?.message}`) }),
    fetchAllRows<{ detachment_id: string }>(() => (supabase as any).from('dar_entries')
      .select('detachment_id, draft_or_submitted')
      .eq('work_date', today)
      .in('draft_or_submitted', ['submitted', 'amended'])
      .order('id'),
    ).catch((e: any) => { throw new Error(`DAR missing — submitted fetch failed: ${e?.message}`) }),
  ])

  // Active detachment ids that have a submitted/amended DAR for today.
  const submittedSet = new Set(submitted.map(s => s.detachment_id))

  // Group supervisors by detachment so each missing detachment surfaces
  // one row + one supervisor name for context.
  const activeStatuses: ReadonlySet<string> = new Set(DETACHMENT_ACTIVE_STATUSES)
  const byDetachment = new Map<string, { name: string; supervisorName: string }>()
  for (const r of supers) {
    if (!r.detachment || !activeStatuses.has(r.detachment.status)) continue
    if (submittedSet.has(r.detachment.id)) continue
    if (!byDetachment.has(r.detachment.id)) {
      byDetachment.set(r.detachment.id, {
        name: r.detachment.name,
        supervisorName: r.supervisor?.full_name ?? '—',
      })
    }
  }

  const missingDetachments = Array.from(byDetachment.entries())
    .map(([id, info]) => ({ id, ...info }))
    .sort((a, b) => a.name.localeCompare(b.name))

  const total = missingDetachments.length
  const severity: CardData['severity'] =
    total >= 5 ? 'danger' :
    total >= 2 ? 'warn'   : 'ok'

  return {
    heroNum: total,
    severity,
    items: missingDetachments.slice(0, 3).map(d => ({
      id: d.id,
      name: d.supervisorName,
      subText: d.name,
      href: `/dashboard/admin/manhour/dar/${d.id}/${today}`,
    })),
    asOfMs: Date.now(),
    viewAllHref: '/dashboard/admin/manhour/dar',
    emptyMessage: 'All detachments have submitted DAR.',
  }
}
