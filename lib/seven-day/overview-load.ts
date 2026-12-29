// The readers behind 7th-Day Approvals' numbers beside the waiting list. Server-only, NOT 'use server': the page gates the viewer first. Both use
// the VIEWER's session client, so RLS decides what is read, and both are all or nothing: a failed read is `{ error }`, never a smaller count.
import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { loadFailedText } from '@/lib/ui/failure-text'
import { monthBoundsPHT } from '@/lib/datetime/pht'
import { DUTY_COLUMNS, readSasBySite, readSiteNames, toSummaryDuties, type DutyRow } from './duty-rows'
import type { OverviewDuty } from './overview'
import type { SummaryRef } from './summary'
import type { SevenDayClientKind, SevenDayLoadResult } from './types'

type OverviewRow = DutyRow & { client_kind: SevenDayClientKind }

/** Both clients' days with no reason yet or returned (any date), and the approved and rejected ones with a duty date in `month` ("YYYY-MM"). */
export async function loadSevenDayOverview(month: string): Promise<SevenDayLoadResult<OverviewDuty[]>> {
  try {
    const supabase = await createClient()
    // The seven_day_* tables are not in the generated Database type yet.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = supabase as any
    const { from, to } = monthBoundsPHT(month)
    const duties = () => db.from('seven_day_duties').select(`${DUTY_COLUMNS}, client_kind`)
    const [open, decided] = await Promise.all([
      fetchAllRows<OverviewRow>(() => duties().in('status', ['pending_sa', 'returned']).order('work_date')),
      fetchAllRows<OverviewRow>(() => duties().in('status', ['approved', 'rejected']).gte('work_date', from).lt('work_date', to).order('work_date')),
    ])
    const rows = [...open, ...decided]
    const siteName = await readSiteNames(supabase, [...new Set(rows.map((r) => r.detachment_id))])
    const byId = new Map(rows.map((r) => [r.id, r]))
    const data = toSummaryDuties(rows, siteName).map((d) => ({ ...d, client: byId.get(d.id)!.client_kind, guardFullName: byId.get(d.id)!.employees?.full_name ?? null }))
    return { ok: true, data }
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    return { error: loadFailedText('the 7th-day duty totals') }
  }
}

/** The current SAs of the given sites (see siteIdsForSas); a site with none has no entry. */
export async function loadSasBySite(siteIds: string[]): Promise<SevenDayLoadResult<Map<string, SummaryRef[]>>> {
  try {
    const supabase = await createClient()
    return { ok: true, data: await readSasBySite(supabase, [...new Set(siteIds)]) }
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    return { error: loadFailedText('the SA names') }
  }
}
