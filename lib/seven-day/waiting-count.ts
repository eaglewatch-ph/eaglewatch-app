// The dashboard card's number: 7th-day cases waiting too long for a decision. Server-only. Reads with the VIEWER's session client, so RLS decides
// what is read; a failed read, or a day whose filing cannot be read, THROWS: never a smaller count.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchKeysetRows } from '@/lib/dashboard/fetch-keyset-rows'
import { diffDaysPHT, phtDateOf } from '@/lib/datetime/pht'
import { approvalKey } from './approvals'
import type { SevenDayClientKind } from './types'

type WaitingDay = { id: string; client_kind: SevenDayClientKind; guard_id: string; streak_start: string; seven_day_submissions: { created_at: string } | null }

/** A case (client, guard, streak) waits since its EARLIEST filing and counts after more than `moreThanDays` PHT days, the approvals page's own days. */
export async function countCasesWaitingTooLong(supabase: SupabaseClient, today: string, moreThanDays: number): Promise<{ count: number; oldestDays: number }> {
  // Paged after the last id read, not by offset: a day decided between two pages would shift an offset and skip a case still waiting.
  const { rows } = await fetchKeysetRows<WaitingDay>(() => supabase.from('seven_day_duties')
    .select('id, client_kind, guard_id, streak_start, seven_day_submissions!current_submission_id(created_at)')
    .eq('status', 'for_approval'), { sort: null, maxRows: Infinity })
  const since = new Map<string, number>()
  for (const r of rows) {
    if (!r.seven_day_submissions) throw new Error('A 7th-day justification could not be read')
    const key = approvalKey(r)
    since.set(key, Math.min(since.get(key) ?? Infinity, Date.parse(r.seven_day_submissions.created_at)))
  }
  const late = [...since.values()].map((at) => diffDaysPHT(phtDateOf(new Date(at).toISOString()), today)).filter((days) => days > moreThanDays)
  return { count: late.length, oldestDays: late.reduce((a, b) => Math.max(a, b), 0) }
}
