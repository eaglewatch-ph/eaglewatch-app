'use server'

// The timesheet page's reads. SAs and the admin tier only; the database then returns only what that user may see, and toView decides what
// of it reaches the browser. The arguments come from the browser and are checked before they reach the database.
import { requireSectionView } from '@/lib/admin-rbac/require'
import { requireSaOrAdmin } from '@/lib/auth'
import { isRealDate } from '@/lib/dmc/cell-scope'
import { loadLateClosingEnds, loadShownLateEnds, loadSoundoffAnchorRows } from '@/lib/dmc/load-soundoff-anchor-rows'
import { buildSoundoffSlots, slotSoundoffIds, type SlotSoundoff } from '@/lib/dmc/soundoff-slots'
import { soundoffFetchWindow } from '@/lib/dmc/soundoffs-by-guard-date'
import { withRateLimit } from '@/lib/rate-limit/wrap'
import { isHalfStart } from '@/lib/timesheet/filters'
import { createClient } from '@/lib/supabase/server'
import { halfDates, halfOf } from '@/lib/timesheet/half-month'
import {
  loadDayHistory, loadStoreNames, loadStoreView, loadTimesheetReads, loadTimesheetStores, loadUserName, mayOpenDay,
} from '@/lib/timesheet/load'
import { servedStores, storeState } from '@/lib/timesheet/store-state'
import type { StoreRead } from '@/lib/timesheet/types'
import { toDayDetail, toDayHistory, toOneDay, toView, type DayReply, type OneDayStore, type StoreView } from '@/lib/timesheet/view'
import { isUuid } from '@/lib/uuid'

type Result<T> = { ok: true; data: T } | { error: string }

const RELOAD = 'Reload the page and try again.'
const NOT_LISTED = 'That store is not on your list.'
const DID_NOT_LOAD = 'The store did not load. Try again.'
const DAY_DID_NOT_LOAD = 'The day did not load. Try again.'
const CANNOT_OPEN = "You can't open this day."
/** More stores than one viewer's list holds. */
const MAX_ASKED = 500

/** A denied role throws; a denied section is returned. */
async function gatedActor(): Promise<{ actor: string } | { error: string }> {
  const access = await requireSaOrAdmin()
  const gate = await requireSectionView('reports-sa')
  return gate.ok ? { actor: access.userId } : { error: gate.error }
}

const viewOf = (read: StoreRead, now: string): StoreView => toView(read, storeState(read, now))

export const openStore = withRateLimit(
  null,
  async (_user, detachmentId: string, halfStart: string): Promise<Result<StoreView>> => {
    const gate = await gatedActor()
    if ('error' in gate) return gate
    if (!isUuid(detachmentId) || typeof halfStart !== 'string' || !isHalfStart(halfStart)) return { error: RELOAD }
    try {
      const [read] = await loadTimesheetReads(gate.actor, [detachmentId], halfStart)
      return read ? { ok: true, data: await loadStoreView(read, storeState(read, new Date().toISOString())) } : { error: NOT_LISTED }
    } catch (error) {
      console.error('[timesheet] store did not load', { detachmentId, error })
      return { error: DID_NOT_LOAD }
    }
  },
)

/** One date of the asked stores. Of the ids from the browser only those on the actor's list are read; the others are left out. */
export const loadOneDay = withRateLimit(
  null,
  async (_user, halfStart: string, date: string, storeIds: string[]): Promise<Result<OneDayStore[]>> => {
    const gate = await gatedActor()
    if ('error' in gate) return gate
    if (typeof halfStart !== 'string' || !isHalfStart(halfStart) || !halfDates(halfStart).includes(date)) return { error: RELOAD }
    if (!Array.isArray(storeIds) || !storeIds.length || storeIds.length > MAX_ASKED || !storeIds.every(isUuid)) return { error: RELOAD }
    try {
      const asked = new Set(storeIds)
      const ids = servedStores(await loadTimesheetStores(gate.actor, halfStart)).flatMap((r) => (asked.has(r.id) ? [r.id] : []))
      if (!ids.length) return { ok: true, data: [] }
      const reads = await loadTimesheetReads(gate.actor, ids, halfStart)
      // A store the list has and the reads do not is a read that did not load, not a store with nothing to show.
      if (reads.length !== ids.length) return { error: DAY_DID_NOT_LOAD }
      const now = new Date().toISOString()
      return { ok: true, data: reads.flatMap((read) => toOneDay(viewOf(read, now), date) ?? []) }
    } catch (error) {
      console.error('[timesheet] one day did not load', { error })
      return { error: DAY_DID_NOT_LOAD }
    }
  },
)

/** The sound-offs of one guard's day that were filed at this store, by id. Only for a guard the store's read has shown the viewer. */
async function daySoundoffIds(detachmentId: string, guardId: string, date: string, now: Date): Promise<DayReply['soundoffIds']> {
  const supabase = await createClient()
  const window = soundoffFetchWindow(date, date)
  const { data, error } = await supabase
    .from('guard_soundoffs')
    .select('id, guard_id, detachment_id, type, submitted_at')
    .eq('guard_id', guardId)
    .eq('detachment_id', detachmentId)
    .is('deleted_at', null)
    .gte('submitted_at', window.fromTs)
    .lte('submitted_at', window.toTs)
  if (error) throw new Error('sound-offs did not load', { cause: error })
  // As on the DMC page: the Start an End closes may sit at another store, and a duty closed days late has its End past the window.
  const anchors = await loadSoundoffAnchorRows([guardId], window)
  const lateEnds = await loadLateClosingEnds(anchors, date, date, now.getTime())
  const shownLateEnds = await loadShownLateEnds(supabase, lateEnds, [detachmentId])
  const slots = buildSoundoffSlots([...((data ?? []) as SlotSoundoff[]), ...shownLateEnds], [...anchors, ...lateEnds])
  return slotSoundoffIds(slots, guardId, date, detachmentId)
}

/** null: the viewer may not open this day. Rights first, then the guard's line, and only then anything about a sound-off. */
async function readDayReply(actor: string, detachmentId: string, guardId: string, date: string): Promise<DayReply | null> {
  if (!(await mayOpenDay(actor, detachmentId, date))) return null
  const [read] = await loadTimesheetReads(actor, [detachmentId], halfOf(date))
  if (!read) return null
  const now = new Date()
  const state = storeState(read, now.toISOString())
  // The guard id comes from the browser: it must be a line the viewer is shown, on a day the guard is on it.
  const view = toView(read, state)
  const line = view.lines.find((l) => l.guardId === guardId)
  const day = line?.days[view.dates.indexOf(date)]
  if (!line || !day || day.mark === 'blank') return null
  const requests = view.level === 'cover'
    ? []
    : view.requests.filter((q) => q.guardId === guardId && (q.date === null || q.date === date))

  const here = (row: { guard_id: string; work_date: string }) => row.guard_id === guardId && row.work_date === date
  // Also the other store of a two-store question about this day, where the read left it visible.
  const storeIds = [
    ...read.facts.elsewhere.filter(here).map((e) => e.detachment_id),
    ...read.facts.requests.filter((q) => requests.some((r) => r.id === q.id)).flatMap((q) => [q.detachment_id, q.other_detachment_id]),
  ].flatMap((id) => (id && id !== detachmentId ? [id] : []))
  const saved = read.facts.days.find(here)
  const [soundoffIds, history, stores, setBy] = await Promise.all([
    daySoundoffIds(detachmentId, guardId, date, now),
    loadDayHistory(actor, detachmentId, guardId, date),
    loadStoreNames([...new Set(storeIds)]),
    saved ? loadUserName(saved.saved_by) : null,
  ])
  const named = view.level === 'cover' ? view : toView(read, state, { stores })
  return {
    soundoffIds, detail: toDayDetail(read, state, guardId, date, { stores, setBy }), history: toDayHistory(history),
    day,
    requests: named.level === 'cover' ? [] : named.requests.filter((q) => requests.some((r) => r.id === q.id)),
    unclear: line.unclear,
  }
}

export const openDay = withRateLimit(
  null,
  async (_user, detachmentId: string, guardId: string, date: string): Promise<Result<DayReply>> => {
    const gate = await gatedActor()
    if ('error' in gate) return gate
    if (!isUuid(detachmentId) || !isUuid(guardId) || typeof date !== 'string' || !isRealDate(date)) return { error: RELOAD }
    try {
      const data = await readDayReply(gate.actor, detachmentId, guardId, date)
      return data ? { ok: true, data } : { error: CANNOT_OPEN }
    } catch (error) {
      console.error('[timesheet] day did not load', { detachmentId, guardId, error })
      return { error: DAY_DID_NOT_LOAD }
    }
  },
)
