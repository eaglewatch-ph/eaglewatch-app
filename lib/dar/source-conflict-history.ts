// lib/dar/source-conflict-history.ts
//
// The read-only history of every time-record source flip (dtr_source_conflicts: sound-off replaced by DAR and back, a prior record kept, a held hold the office
// decided), for the "History" tab of the DAR dashboard (#2968, Rev 3). Read through the gated definer RPC `dar_source_conflict_history` with the SESSION client
// (admin tier AND Manhour view). Open holds are not in it: they live on the Held tab. Filters come from the page's search params so a link is shareable.
import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { isUuid } from '@/lib/uuid'
import { addDaysPHT } from '@/lib/datetime/pht'
import { HISTORY_PAGE_SIZE, isMissingFunction } from '@/lib/dar/closed-hold-text'

export const HISTORY_DEFAULT_DAYS = 90
/** The two sources the table holds (dtr_entries.source has no CHECK list); anything else in the URL is ignored. */
export const HISTORY_SOURCES = ['soundoff', 'dar'] as const

export type HistoryFilters = { site: string | null; from: string | null; to: string | null; source: 'soundoff' | 'dar' | null; page: number }

export type HistoryRow = {
  id: string
  guardName: string
  workDate: string
  detachmentId: string | null
  detachmentName: string | null
  attemptDetachmentId: string | null
  attemptDetachmentName: string | null
  fromSource: string | null
  toSource: string | null
  resolution: string
  outcome: string | null
  wasManuallyEdited: boolean
  priorTimeIn: string | null
  priorTimeOut: string | null
  priorHours: number | null
  newTimeIn: string | null
  newTimeOut: string | null
  newHours: number | null
  resolvedByName: string | null
  closedOverrideSites: string[]
}

/** `denied`: the viewer has no Manhour view (42501): the tab is left out rather than shown empty. */
export type HistoryResult = { rows: HistoryRow[]; total: number; failed: boolean; denied?: boolean }

const YMD = /^\d{4}-\d{2}-\d{2}$/
type Params = Record<string, string | string[] | undefined>
const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v)

/** Whether the URL asks for the History tab (any hist_ param): it opens on that tab instead of the first one with rows. */
export const wantsHistoryTab = (sp: Params): boolean => Object.keys(sp).some(k => k.startsWith('hist_'))

/** The filters from `hist_site`, `hist_from`, `hist_to`, `hist_source`, `hist_page`. Default range: the last 90 days (an explicit empty `hist_from=` means no start). */
export function parseHistoryFilters(sp: Params, today: string): HistoryFilters {
  const raw = (k: string) => one(sp[k])?.trim()
  const fromRaw = raw('hist_from')
  const from = fromRaw === undefined ? addDaysPHT(today, -HISTORY_DEFAULT_DAYS) : YMD.test(fromRaw) ? fromRaw : null
  const toRaw = raw('hist_to')
  let to = toRaw && YMD.test(toRaw) ? toRaw : null
  // The database refuses from > to (22023): swap here so a hand-edited link still shows something.
  let start = from
  if (start && to && start > to) { const t = start; start = to; to = t }
  const src = raw('hist_source')
  const page = Number(raw('hist_page'))
  return {
    site: raw('hist_site') && isUuid(raw('hist_site')) ? raw('hist_site')! : null,
    from: start,
    to,
    source: src === 'soundoff' || src === 'dar' ? src : null,
    page: Number.isInteger(page) && page >= 1 && page <= 10_000 ? page : 1,
  }
}

const num = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : Number(v))

export async function loadSourceConflictHistory(f: HistoryFilters): Promise<HistoryResult> {
  try {
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any).rpc('dar_source_conflict_history', {
      p_detachment_id: f.site, p_from: f.from, p_to: f.to, p_source: f.source,
      p_limit: HISTORY_PAGE_SIZE, p_offset: (f.page - 1) * HISTORY_PAGE_SIZE,
    })
    if (error) {
      if (error.code === '42501' || isMissingFunction(error.code)) return { rows: [], total: 0, failed: false, denied: true }
      console.error('[dar/source-conflict-history] list failed', { code: error.code, error })
      return { rows: [], total: 0, failed: true }
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const list = (data ?? []) as any[]
    const rows = list.map((r): HistoryRow => ({
      id: String(r.id),
      guardName: r.guard_name ?? 'A guard',
      workDate: String(r.work_date),
      detachmentId: r.detachment_id ? String(r.detachment_id) : null,
      detachmentName: r.detachment_name ?? null,
      attemptDetachmentId: r.attempt_detachment_id ? String(r.attempt_detachment_id) : null,
      attemptDetachmentName: r.attempt_detachment_name ?? null,
      fromSource: r.from_source ?? null,
      toSource: r.to_source ?? null,
      resolution: String(r.resolution),
      outcome: r.outcome ?? null,
      wasManuallyEdited: r.was_manually_edited === true,
      priorTimeIn: r.prior_time_in ?? null,
      priorTimeOut: r.prior_time_out ?? null,
      priorHours: num(r.prior_hours_worked),
      newTimeIn: r.new_time_in ?? null,
      newTimeOut: r.new_time_out ?? null,
      newHours: num(r.new_hours_worked),
      resolvedByName: r.resolved_by_name ?? null,
      closedOverrideSites: Array.isArray(r.closed_override_sites) ? r.closed_override_sites.map(String) : [],
    }))
    return { rows, total: list.length > 0 ? Number(list[0].total_count) : 0, failed: false }
  } catch (e) {
    console.error('[dar/source-conflict-history] list threw', { error: e })
    return { rows: [], total: 0, failed: true }
  }
}
