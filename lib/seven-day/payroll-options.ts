// The batch + period picker of the "Payroll list" button: the payroll batches of the detachments the viewer can see for this client, with their periods (start_date / end_date,
// never the old cutoff_* columns). Server-only, not 'use server'. A failed read is an `{ error }`, never an empty picker.
import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { loadFailedText } from '@/lib/ui/failure-text'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import type { SevenDayClientKind } from './types'
import type { PayrollPickerBatch } from './payroll-types'

export const CLIENT_NAME: Record<SevenDayClientKind, string> = { mcdonalds: 'McDonalds', 'planet-sports': 'Planet Sports' }
const MAX_PERIODS_PER_BATCH = 24

/** `today` (PHT date, from the request) bounds the picker: periods are stored ahead of time, and a day can only be approved in a period that has started. */
export async function loadPayrollPickerOptions(clientKind: SevenDayClientKind, today: string): Promise<{ ok: true; data: PayrollPickerBatch[] } | { error: string }> {
  try {
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = supabase as any
    const dets = await fetchAllRows<{ id: string; batch_id: string | null }>(
      () => db.from('detachments').select('id, batch_id, clients!inner(name)').eq('clients.name', CLIENT_NAME[clientKind]).not('batch_id', 'is', null),
    )
    const batchIds = [...new Set(dets.map((d) => d.batch_id).filter((b): b is string => !!b))]
    if (batchIds.length === 0) return { ok: true, data: [] }
    const batches = await selectInChunksStrict<{ id: string; batch_number: number }>(batchIds, (c) => db.from('payroll_batches').select('id, batch_number').in('id', c))
    const periods = await selectInChunksStrict<{ id: string; batch_id: string; period_code: string; start_date: string; end_date: string }>(
      batchIds, (c) => db.from('payroll_periods').select('id, batch_id, period_code, start_date, end_date').in('batch_id', c).order('start_date', { ascending: false }),
    )
    const out: PayrollPickerBatch[] = batches
      .sort((a, b) => a.batch_number - b.batch_number)
      .map((b) => ({
        id: b.id,
        label: `Batch ${b.batch_number}`,
        periods: periods
          .filter((p) => p.batch_id === b.id && p.start_date <= today)
          .sort((a, c) => (a.start_date < c.start_date ? 1 : a.start_date > c.start_date ? -1 : a.id < c.id ? -1 : 1))
          .slice(0, MAX_PERIODS_PER_BATCH)
          .map((p) => ({ id: p.id, label: `${p.period_code} (${formatShortDatePHT(p.start_date, { year: true })} to ${formatShortDatePHT(p.end_date, { year: true })})` })),
      }))
    return { ok: true, data: out }
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    return { error: loadFailedText('the payroll batches') }
  }
}
