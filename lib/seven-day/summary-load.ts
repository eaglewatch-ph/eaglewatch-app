// The reader behind the 7th-Day Duty monthly summary. Server-only, NOT 'use server': the page gates the viewer first. It reads the table with the
// VIEWER's session client, so the RLS of seven_day_duties decides what each viewer counts (as with seven_day_page, which is SECURITY INVOKER).
// Every read is all or nothing: a failed one is `{ error }`, never a smaller count or a zero.
import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { loadFailedText } from '@/lib/ui/failure-text'
import { monthBoundsPHT } from '@/lib/datetime/pht'
import { DUTY_COLUMNS, readSasBySite, readSiteNames, toSummaryDuties, type DutyRow } from './duty-rows'
import { buildSummaryCases, type SummaryCase } from './summary'
import type { SevenDayClientKind, SevenDayLoadResult } from './types'

/** The cases of one client's 7th-day duty days in one month ("YYYY-MM"), void days left out. */
export async function loadSevenDaySummary(clientKind: SevenDayClientKind, month: string): Promise<SevenDayLoadResult<SummaryCase[]>> {
  try {
    const supabase = await createClient()
    // The seven_day_* tables are not in the generated Database type yet.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = supabase as any
    const { from, to } = monthBoundsPHT(month)
    const rows = await fetchAllRows<DutyRow>(() =>
      db.from('seven_day_duties').select(DUTY_COLUMNS).eq('client_kind', clientKind).neq('status', 'void').gte('work_date', from).lt('work_date', to).order('work_date'),
    )

    const siteIds = [...new Set(rows.map((r) => r.detachment_id))]
    const [siteName, sasBySite] = await Promise.all([readSiteNames(supabase, siteIds), readSasBySite(supabase, siteIds)])
    return { ok: true, data: buildSummaryCases(toSummaryDuties(rows, siteName), sasBySite) }
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    return { error: loadFailedText('the 7th-day duty summary') }
  }
}
