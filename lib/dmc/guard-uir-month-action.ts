'use server'

// One guard's month of incident reports for the Sound-off board's guard box, loaded only when the tab is opened.
// SA or admin tier, with the store in the viewer's scope on that date: the same people the guard UIR history page admits. Every read
// is the viewer's own client, so another site's duty never shows (a day with nothing at their stores is 'none', never "off").
import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdmin } from '@/lib/auth'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { gateFor, inScope, isRealDate } from '@/lib/dmc/cell-scope'
import { UIR_LACKING_BELOW } from '@/lib/dmc/cell-compliance'
import { closedStartAt, type StartEndRow } from '@/lib/soundoff/edit-lock'
import { addDaysPHT, monthBoundsPHT, phtDateOf, todayPHT } from '@/lib/datetime/pht'
import { UUID_RE } from '@/lib/uuid'
import type { GuardUirDay, GuardUirMonth } from '@/app/dashboard/reports/securityassistant/_shared/soundoff-board-types'

export type GuardUirMonthInput = {
  guardId: string
  /** The detachment the box was opened at, and the date it was opened on: the scope check. */
  storeId: string
  date: string
  /** YYYY-MM */
  month: string
}

const ERR_DENIED = "You don't have access to this guard's reports."
const ERR_INVALID = 'That request was not valid. Reload the page and try again.'
const ERR_FAILED = "Couldn't load this guard's month. Try again."

/** An open duty is taken as over this long after its Start. */
const OPEN_DUTY_MS = 24 * 60 * 60 * 1000

/** A read that must not fail quietly: throws, else the rows. */
function rows<T>(res: { data: unknown; error: unknown }): T[] {
  if (res.error || !Array.isArray(res.data)) throw res.error ?? new Error('read returned nothing')
  return res.data as T[]
}

export async function loadGuardUirMonth(input: GuardUirMonthInput): Promise<{ ok: true; data: GuardUirMonth } | { error: string }> {
  const { guardId, storeId, date, month } = input ?? {}
  if (!UUID_RE.test(guardId ?? '') || !UUID_RE.test(storeId ?? '') || !isRealDate(date ?? '') || !isRealDate(`${month}-01`)) {
    return { error: ERR_INVALID }
  }

  try {
    const gate = await gateFor('reports-sa')
    if (!gate.ok) return { error: ERR_DENIED }
    // The cell gate also admits a supervisor-only viewer; a guard's UIR history does not.
    try {
      await requireSaOrAdmin()
    } catch (e) {
      if (isNextRedirect(e)) throw e
      return { error: ERR_DENIED }
    }
    const supabase = await createClient()
    if (!(await inScope(supabase, gate, [storeId], date))) return { error: ERR_DENIED }

    const first = monthBoundsPHT(month).from
    const last = addDaysPHT(monthBoundsPHT(month).to, -1) // `to` is the first of the next month
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = supabase as any
    const [countRes, soundoffRes, owedRes, lastRes] = await Promise.all([
      // 0 = a counted duty day with nothing filed; no row = not a counted day for this viewer.
      sb.rpc('uir_guard_day_counts', { p_guard_ids: [guardId], p_from: first, p_to: last }),
      // The night before the month and the morning after it, so a duty across either edge pairs.
      sb.from('guard_soundoffs')
        .select('id, type, submitted_at, detachment_id')
        .eq('guard_id', guardId)
        .is('deleted_at', null)
        .gte('submitted_at', `${addDaysPHT(first, -1)}T00:00:00+08:00`)
        .lt('submitted_at', `${addDaysPHT(last, 3)}T00:00:00+08:00`)
        .order('submitted_at', { ascending: true })
        .order('id', { ascending: true }),
      // A day in this view is counted AND owed (the store's client requires UIRs on that date).
      sb.from('v_uir_shortfall_daily').select('report_date').eq('guard_id', guardId).gte('report_date', first).lte('report_date', last),
      sb.from('guard_uirs')
        .select('id, uir_ref, incident_date, store_id, detachment_id')
        .eq('guard_id', guardId)
        .is('deleted_at', null)
        .order('incident_date', { ascending: false })
        .limit(1),
    ])

    const counts = new Map(rows<{ duty_date: string; uir_count: number }>(countRes).map((r) => [r.duty_date, Number(r.uir_count)]))
    const owed = new Set(rows<{ report_date: string }>(owedRes).map((r) => r.report_date))
    const soundoffs = rows<StartEndRow>(soundoffRes)
    const closed = new Set(soundoffs.map((_, i) => closedStartAt(soundoffs, i)?.id))
    const starts = soundoffs.filter((r) => r.type === 'start')
    const dayOffs = new Set(soundoffs.filter((r) => r.type === 'day_off').map((r) => phtDateOf(r.submitted_at)))

    const today = todayPHT()
    const now = Date.now()
    const days: GuardUirDay[] = []
    for (let day = first; day <= last; day = addDaysPHT(day, 1)) {
      const mine = starts.filter((s) => phtDateOf(s.submitted_at) === day)
      // A duty on a filed day off is a duty.
      const kind = counts.has(day) || mine.length > 0 ? 'duty' : dayOffs.has(day) ? 'off' : 'none'
      const count = counts.get(day) ?? null
      const dayOwed = kind === 'duty' && owed.has(day)
      const finished = mine.length > 0
        ? mine.every((s) => closed.has(s.id) || now - Date.parse(s.submitted_at) > OPEN_DUTY_MS)
        : day < today
      days.push({ date: day, count, kind, owed: dayOwed, short: dayOwed && finished && count !== null && count < UIR_LACKING_BELOW })
    }

    let lastUir: GuardUirMonth['lastUir'] = null
    const [report] = rows<{ id: string; uir_ref: string | null; incident_date: string; store_id: string | null; detachment_id: string | null }>(lastRes)
    if (report) {
      const { data: place, error } = report.detachment_id
        ? await sb.from('detachments').select('name').eq('id', report.detachment_id).maybeSingle()
        : report.store_id
          ? await sb.from('stores').select('name').eq('id', report.store_id).maybeSingle()
          : { data: null, error: null }
      if (error) throw error
      lastUir = { id: report.id, ref: report.uir_ref, date: phtDateOf(report.incident_date), storeName: place?.name ?? null }
    }
    return { ok: true, data: { month, days, lastUir } }
  } catch (e) {
    if (isNextRedirect(e)) throw e
    console.error('[guard-uir-month] load failed', { storeId, error: e })
    return { error: ERR_FAILED }
  }
}
