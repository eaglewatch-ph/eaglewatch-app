// The dashboard card's number: 7th-day cases waiting too long for a decision. Server-only. Reads with the VIEWER's session client, so RLS decides
// what is read; a failed read, or a day whose filing cannot be read, THROWS: never a smaller count.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { diffDaysPHT, phtDateOf } from '@/lib/datetime/pht'
import { approvalKey } from './approvals'
import type { SevenDayClientKind } from './types'

type WaitingDay = { client_kind: SevenDayClientKind; guard_id: string; streak_start: string; seven_day_submissions: { created_at: string } | null }

/** A case (client, guard, streak) waits since its EARLIEST filing and counts after more than `moreThanDays` PHT days, the approvals page's own days. */
export async function countCasesWaitingTooLong(supabase: SupabaseClient, today: string, moreThanDays: number): Promise<{ count: number; oldestDays: number }> {
  const rows = await fetchAllRows<WaitingDay>(() => supabase.from('seven_day_duties')
    .select('id, client_kind, guard_id, streak_start, seven_day_submissions!current_submission_id(created_at)')
    .eq('status', 'for_approval'))
  const since = new Map<string, number>()
  for (const r of rows) {
    if (!r.seven_day_submissions) throw new Error('A 7th-day justification could not be read')
    const key = approvalKey(r)
    since.set(key, Math.min(since.get(key) ?? Infinity, Date.parse(r.seven_day_submissions.created_at)))
  }
  const late = [...since.values()].map((at) => diffDaysPHT(phtDateOf(new Date(at).toISOString()), today)).filter((days) => days > moreThanDays)
  return { count: late.length, oldestDays: late.reduce((a, b) => Math.max(a, b), 0) }
}
