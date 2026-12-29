// The count behind "N cases need a 7th-day duty reason" on the home pages. Server-only, NOT 'use server': the component gates the viewer first.
// It reads the duty days with the VIEWER's session client (RLS), then keeps the days at the sites the reason would be filed for: a dated coverage
// window lets an SA read a day they may not file for. A failed read is `{ error }`, never a zero.
import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { loadFailedText } from '@/lib/ui/failure-text'
import { APPROVAL_CLIENTS } from './approvals'
import { loadSaSites, loadSevenDayStatus, loadViewerSites } from './load'
import type { SevenDayClientKind, SevenDayLoadResult } from './types'

export type ReasonsToFile = { client: SevenDayClientKind; cases: number; days: number }

type OpenDay = { guard_id: string; streak_start: string; client_kind: SevenDayClientKind; detachment_id: string }

async function readOpenDays(): Promise<SevenDayLoadResult<OpenDay[]>> {
  try {
    const supabase = await createClient()
    // The seven_day_* tables are not in the generated Database type yet.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = supabase as any
    const rows = await fetchAllRows<OpenDay>(() =>
      db.from('seven_day_duties').select('id, guard_id, streak_start, client_kind, detachment_id').in('status', ['pending_sa', 'returned']),
    )
    return { ok: true, data: rows }
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    return { error: loadFailedText('the 7th-day duty days') }
  }
}

/** Open cases and days per client, at `saId`'s sites or (null) the viewer's own. Clients with none are left out; the switch off gives none. */
export async function loadReasonsToFile(saId: string | null): Promise<SevenDayLoadResult<ReasonsToFile[]>> {
  const [status, sites, days] = await Promise.all([loadSevenDayStatus(), saId ? loadSaSites(saId) : loadViewerSites(), readOpenDays()])
  if ('error' in status) return status
  if (!status.data.active) return { ok: true, data: [] }
  if ('error' in sites) return sites
  if ('error' in days) return days

  const mine = new Set(sites.data)
  const counts = APPROVAL_CLIENTS.map((client) => {
    const kept = days.data.filter((d) => d.client_kind === client && mine.has(d.detachment_id))
    return { client, cases: new Set(kept.map((d) => `${d.guard_id}:${d.streak_start}`)).size, days: kept.length }
  })
  return { ok: true, data: counts.filter((c) => c.cases > 0) }
}
