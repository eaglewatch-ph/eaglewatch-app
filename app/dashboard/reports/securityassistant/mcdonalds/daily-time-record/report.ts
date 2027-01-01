// What the export and the print page hold: the stores the address asks for, read as the signed-in user through the page's own loaders and
// filters, and built from the view (the allowlist), so a covering SA gets the covered dates only. No UIR, no notes, no reasons. Gates
// nothing: the route and the page gate first and pass the gate's user id as `actor`.
import 'server-only'
import { dayLook } from '@/components/reports/timesheet/DayCell'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { matchesAll, parseFilters, STATUS_LABELS } from '@/lib/timesheet/filters'
import { halfDates, halfOf, prevHalf } from '@/lib/timesheet/half-month'
import { buildList, defaultHalf, listedStores, toSummary, uncheckedCount } from '@/lib/timesheet/list'
import { loadTimesheetReads, loadTimesheetStores } from '@/lib/timesheet/load'
import { printOf, storeState } from '@/lib/timesheet/store-state'
import { toView, type StoreView, type ViewDay } from '@/lib/timesheet/view'

export type ReportStore = {
  id: string
  name: string
  status: string
  /** The columns of this store: the covered dates only for a covered store. */
  dates: string[]
  lines: { guardId: string; guard: string; cells: string[]; total: number }[]
}
export type Report = {
  half: string
  /** Every date any store holds, in order. */
  dates: string[]
  groups: { key: string; name: string; sa: string; stores: ReportStore[] }[]
}

/** One day in words and figures: a file and a black and white print have no marks. */
function cellText(day: ViewDay): string {
  const { text } = dayLook(day)
  const notes: string[] = []
  if (day.mark === 'count' && day.uncounted) notes.push('not counted')
  if ((day.mark === 'count' || day.mark === 'off') && day.by === 'hand') notes.push('by hand')
  if (day.mark === 'round' || day.mark === 'decide') notes.push('to decide')
  if (day.mark === 'waiting') notes.push('waiting')
  if (day.mark === 'look_again') notes.push('look again')
  return [text, notes.length ? `(${notes.join(', ')})` : ''].filter(Boolean).join(' ')
}

const reportStore = (name: string, view: StoreView): ReportStore => ({
  id: view.id,
  name,
  status: view.level === 'cover' ? 'Covering, read only' : STATUS_LABELS[view.status],
  dates: view.dates,
  lines: view.lines.map((l) => ({
    guardId: l.guardId, guard: view.names[l.guardId] ?? 'Name not on file', cells: l.days.map(cellText), total: l.total,
  })),
})

export async function loadReport(
  actor: string,
  params: URLSearchParams | Record<string, string | string[] | undefined>,
): Promise<Report> {
  const today = getRequestTodayPHT()
  const now = new Date(getRequestNow()).toISOString()

  // The half month the page itself would open on when the address names none.
  let half = parseFilters(params, { seesAll: false }).half
  if (!half) half = defaultHalf(today, uncheckedCount(await loadTimesheetStores(actor, prevHalf(halfOf(today)))))
  const rows = await loadTimesheetStores(actor, half)
  const seesAll = rows.some((r) => r.level === 'office' || r.level === 'head_sa')
  const filters = parseFilters(params, { seesAll })
  const listed = listedStores(rows, filters.sa).rows

  const ids = listed.map((r) => r.id)
  const reads = await loadTimesheetReads(actor, ids, half)
  if (reads.length !== ids.length) throw new Error('timesheet reads did not load for every listed store')
  const worked = reads.map((read) => ({ read, state: storeState(read, now) }))
  const views = new Map(worked.map(({ read, state }) => [read.detachment_id, toView(read, state)]))
  const summaries = new Map(
    worked
      .filter(({ read }) => read.level !== 'cover')
      .map(({ read, state }) => [read.detachment_id, toSummary(read, state, printOf(state))]),
  )

  const groups = buildList(listed, summaries, { seesAll }).flatMap((g) => {
    const stores = g.stores
      .filter((s) => matchesAll(s, filters))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((s) => reportStore(s.name, views.get(s.id)!))
    return stores.length ? [{ key: g.key, name: g.name, sa: g.kind === 'sa' || g.kind === 'unassigned' ? g.name : '', stores }] : []
  })
  const held = new Set(groups.flatMap((g) => g.stores.flatMap((s) => s.dates)))
  return { half, dates: halfDates(half).filter((d) => held.has(d)), groups }
}
