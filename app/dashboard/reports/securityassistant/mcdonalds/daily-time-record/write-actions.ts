'use server'

// The timesheet page's writes. SAs and the admin tier with edit rights only; the database then decides store by store. The browser sends
// intent and what the page showed: every press reads the store again, and on `changed` once more, before it calls the database with rows,
// totals and a stamp worked out here. `p_actor` is the id the gate returned, never a value from the browser.
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { requireSaOrAdmin } from '@/lib/auth'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { loadDmcGuardPool } from '@/lib/dmc/guard-pool'
import { withRateLimit } from '@/lib/rate-limit/wrap'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  buildCheck, buildDays, CANNOT_CHANGE, changedSince, DID_NOT_GO, isKnownBy, isNote, isReason, isShift, NOTE_MAX, replyText, sameShift,
  shiftShown, STORE_CHANGED, viewDay, type DayIntent, type DayShown, type DayWrite, type ShiftShown, type ShiftTotal,
} from '@/lib/timesheet/build-write'
import { copyLine, copyPrint, copyStore, linesOf } from '@/lib/timesheet/copy'
import { isHalfStart } from '@/lib/timesheet/filters'
import { halfDates } from '@/lib/timesheet/half-month'
import { loadCompare, loadStoreView, loadTimesheetReads } from '@/lib/timesheet/load'
import { printOf, storeState, type StoreState } from '@/lib/timesheet/store-state'
import type { ReasonCode, RequestKind, Shift, StoreRead } from '@/lib/timesheet/types'
import type { StoreView } from '@/lib/timesheet/view'
import { isUuid } from '@/lib/uuid'

type Result<T> = { ok: true; data: T } | { error: string }
/** `store` is the store as it reads after the write, to paint from; null when it did not load (the write stands). */
type Painted<T = unknown> = Result<T & { store: StoreView | null }>

export type AnswerCode = 'approve' | 'refuse' | 'hold' | 'here' | 'there' | 'done' | 'gone'
export type EmptyPostsInput = {
  date: string; shift: Shift; posts: number; reason?: ReasonCode | null; note?: string | null; shown: ShiftShown
  /** When the "post was empty" answer on the page was saved; null: the page showed none. */
  shownEmpty: string | null
}
export type NoOrderInput = { ds: number | null; ns: number | null; reason?: string | null; print: string }
export type AddGuardInput = { guardId: string; from: string; to: string }
export type AskInput = {
  kind: 'two_stores' | 'sent_up' | 'over_order'
  date: string
  /** Null: about a shift. */
  guardId?: string | null
  shift?: Shift | null
  reason?: ReasonCode | null
  note?: string | null
  /** For a guard's day, what the page showed of it; for a shift, its numbers. */
  shownDay?: DayShown
  shownShift?: ShiftShown
}
/** What the copy box shows: the dates, the guards in the order they paste, and a print per line and for the store. */
export type CopyBoxData = { dates: string[]; lines: { guardId: string; name: string; print: string }[]; print: string }
export type AnswerInput = {
  /** The store on screen: the one that asked, or the other one of a two-store question. */
  detachmentId: string
  halfStart: string
  answer: AnswerCode
  /** By store id, what the page showed of the guard's day: both stores for a two-store question. */
  shown?: Record<string, DayShown>
  shownShift?: ShiftShown
  /** The store's print, for a repeat fill. */
  print?: string
  /** 'here' and 'done': the day to save with the answer. */
  day?: DayIntent
  note?: string | null
}

const RELOAD = 'Reload the page and try again.'
const BUSY = 'The store is busy. Try again in a moment.'
const SHIFT_CHANGED = 'This shift changed while you were looking. Look at it again.'
const LOOKS_DIFFERENT = 'This store changed while you were looking. Look at it again.'
const NOT_CHECKED_CHANGED = 'This store changed while you were looking. It was not checked.'
const WRITE_IN_NOTE = 'Write it down in the note.'
const NOTHING_COPIED = 'This store changed since you opened this box. Nothing was copied. Close it and look again.'
const NOT_MARKED = 'This store changed since you opened this box. It was not marked as copied.'
const DID_NOT_LOAD = 'The store did not load. Try again.'
const MAX_DAYS = 200
const MAX_STORES = 200
const CHOICES = ['ordered', 'hours', 'off', 'keep', 'use_new']
const OFF_KINDS = ['day_off', 'absent', 'leave']
const ANSWERS: Record<RequestKind, AnswerCode[]> = {
  over_order: ['approve', 'refuse', 'hold'],
  repeat_fill: ['approve', 'refuse', 'hold'],
  two_stores: ['here', 'there', 'hold', 'gone'],
  sent_up: ['done', 'hold'],
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// The steps every write shares

async function gatedWriter(): Promise<{ actor: string } | { error: string }> {
  const access = await requireSaOrAdmin()
  const gate = await requireSectionEdit('reports-sa')
  return gate.ok ? { actor: access.userId } : { error: gate.error }
}

type Reply = {
  status: 'ok' | 'changed' | 'two_stores' | 'refused'
  why?: string
  saved?: number
  waiting?: number
  undone?: number
  id?: string
  request?: string
}
type Outcome = { reply: Reply } | { error: string }

async function call(fn: string, args: Record<string, unknown>): Promise<Outcome> {
  const { data, error } = await createAdminClient().rpc(fn, args)
  if (!error) return { reply: data as Reply }
  if (error.code === '42501') return { error: CANNOT_CHANGE }
  if (error.code === '55P03' || error.code === '40P01') return { error: BUSY }
  console.error('[timesheet] write did not go through', { code: error.code })
  return { error: DID_NOT_GO }
}

/** One press: on `changed` the store is read and worked out once more, and after that the person is told. */
async function press(attempt: () => Promise<Outcome>): Promise<Result<Reply>> {
  try {
    let out = await attempt()
    if ('reply' in out && out.reply.status === 'changed') out = await attempt()
    if ('error' in out) return out
    return out.reply.status === 'ok' ? { ok: true, data: out.reply } : { error: replyText(out.reply) }
  } catch (error) {
    console.error('[timesheet] write did not go through', { error })
    return { error: DID_NOT_GO }
  }
}

/** A fresh read of one store the viewer holds; null for a store that is not theirs or only covered. */
async function readOne(actor: string, detachmentId: string, halfStart: string): Promise<{ read: StoreRead; state: StoreState } | null> {
  const [read] = await loadTimesheetReads(actor, [detachmentId], halfStart)
  if (!read || read.level === 'cover') return null
  return { read, state: storeState(read, new Date().toISOString()) }
}

/** The store after a write. The write stands when this does not load. */
async function viewAfter(actor: string, detachmentId: string, halfStart: string): Promise<StoreView | null> {
  try {
    const at = await readOne(actor, detachmentId, halfStart)
    return at ? await loadStoreView(at.read, at.state) : null
  } catch (error) {
    console.error('[timesheet] store did not load after a write', { detachmentId, error })
    return null
  }
}

/** Ids, dates, hours and codes only: never a name or a note. */
const audit = (action: string, detachmentId: string | null, metadata: Record<string, unknown>) =>
  logAuditEvent({ action, resourceType: 'timesheet', resourceId: detachmentId ?? undefined, metadata })

/**
 * A read for an entry that says what the database wrote, not what the browser sent. The write does not depend on it: a read that fails costs
 * the entry its detail and nothing else (null).
 */
async function auditRead<T>(read: () => PromiseLike<{ data: unknown; error: { code?: string } | null }>): Promise<T | null> {
  try {
    const { data, error } = await read()
    if (!error) return data as T | null
    console.error('[timesheet] a read for the audit entry did not load', { code: error.code })
  } catch (error) {
    console.error('[timesheet] a read for the audit entry did not load', { error })
  }
  return null
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// The arguments, which come from the browser

const isStoreHalf = (detachmentId: unknown, halfStart: unknown): boolean =>
  isUuid(detachmentId) && typeof halfStart === 'string' && isHalfStart(halfStart)
const inHalf = (halfStart: string, date: unknown): date is string => halfDates(halfStart).includes(date as string)
const isDayShown = (v: DayShown | undefined): boolean =>
  !!v && (v.version === null || Number.isInteger(v.version)) && typeof v.value === 'string'
const isShiftShown = (v: ShiftShown | undefined): boolean => !!v && Number.isFinite(v.guards) && Number.isFinite(v.hours)
const optional = (v: unknown, is: (x: unknown) => boolean): boolean => v == null || is(v)

const isIntent = (halfStart: string, i: DayIntent | undefined): boolean =>
  !!i && isUuid(i.guardId) && inHalf(halfStart, i.date) && CHOICES.includes(i.choice) && isDayShown(i.shown) &&
  optional(i.shift, isShift) && optional(i.hours, (h) => Number.isFinite(h)) && optional(i.offKind, (k) => OFF_KINDS.includes(k as string)) &&
  optional(i.reason, isReason) && optional(i.knownBy, isKnownBy) && isNote(i.note)

// ---------------------------------------------------------------------------------------------------------------------------------------
// Days

/** One batch id is one press: the page makes it, so a retry of the same press gets its first answer. */
export const saveDays = withRateLimit(
  null,
  async (_user, detachmentId: string, halfStart: string, batchId: string, intent: DayIntent[]): Promise<
    Painted<{ saved: number; waiting: number; batch: string }>
  > => {
    const gate = await gatedWriter()
    if ('error' in gate) return gate
    if (!isStoreHalf(detachmentId, halfStart) || !isUuid(batchId)) return { error: RELOAD }
    if (!Array.isArray(intent) || !intent.length || intent.length > MAX_DAYS || !intent.every((i) => isIntent(halfStart, i))) {
      return { error: RELOAD }
    }
    if (new Set(intent.map((i) => `${i.guardId}|${i.date}`)).size !== intent.length) return { error: RELOAD }
    // Postgres writes ids in lower case, and the history's json is matched as text.
    batchId = batchId.toLowerCase()

    const send = (p_stamp: string | null, p_days: Partial<DayWrite>[], p_over: ShiftTotal[]) =>
      call('timesheet_save_days', {
        p_actor: gate.actor, p_detachment: detachmentId, p_half_start: halfStart, p_stamp, p_days, p_over, p_batch: batchId,
      })
    // The database answers a used batch id with its first result before it looks at anything else, so any send can be the same press again.
    // Save lines that were there before this one say so.
    const used = await auditRead<unknown[]>(() => createAdminClient()
      .from('timesheet_log').select('id').eq('batch_id', batchId).eq('action', 'save').limit(1))
    /** The answer was to the same press again. */
    let repeat = false
    const out = await press(async () => {
      repeat = false
      const at = await readOne(gate.actor, detachmentId, halfStart)
      if (!at) return { error: CANNOT_CHANGE }
      const built = buildDays(at.state, at.read, intent)
      if (!('error' in built)) return send(at.read.stamp, built.days, built.over)
      // The same press again reads its own days as saved. The database answers a used batch id before it looks at anything else; with
      // a stamp that matches nothing, an unused one writes nothing.
      const first = await send('', intent.map((i) => ({ guard_id: i.guardId, work_date: i.date, kind: 'worked', how: 'changed' })), [])
      if (!('reply' in first && first.reply.status === 'ok')) return built
      repeat = true
      return first
    })
    if ('error' in out) return out
    const { saved = 0, waiting = 0 } = out.data
    // The days come from the history: on a repeat nothing was written now, and the list sent this time may not be the first one. At most
    // MAX_DAYS lines, so one read. Never `new` whole: it holds the person's note.
    const lines = await auditRead<{ guard_id: string; work_date: string; how: string; reason: string | null }[]>(() => createAdminClient()
      .from('timesheet_log').select('guard_id, work_date, how:new->>how, reason:new->>reason')
      .eq('batch_id', batchId).eq('action', 'save').order('guard_id').order('work_date'))
    // A first press still on its way had no lines to find: its days are then not the days sent this time. A read that failed says nothing.
    const sent = new Set(intent.map((i) => `${i.guardId.toLowerCase()}|${i.date}`))
    if (used?.length || (lines && (lines.length !== sent.size || lines.some((l) => !sent.has(`${l.guard_id.toLowerCase()}|${l.work_date}`))))) {
      repeat = true
    }
    await audit(AUDIT_ACTIONS.timesheet.save, detachmentId, {
      half_start: halfStart, batch_id: batchId, saved, waiting, ...(repeat ? { repeat: true } : {}),
      ...(lines ? { days: lines.map((l) => ({ guard_id: l.guard_id, work_date: l.work_date, how: l.how, reason: l.reason })) } : {}),
    })
    return { ok: true, data: { saved, waiting, batch: batchId, store: await viewAfter(gate.actor, detachmentId, halfStart) } }
  },
)

/** The database finds the press's rows by the batch id; the store and half month are only for the repaint. */
export const undoBatch = withRateLimit(
  null,
  async (_user, detachmentId: string, halfStart: string, batchId: string): Promise<Painted<{ undone: number }>> => {
    const gate = await gatedWriter()
    if ('error' in gate) return gate
    if (!isStoreHalf(detachmentId, halfStart) || !isUuid(batchId)) return { error: RELOAD }
    batchId = batchId.toLowerCase()
    const out = await press(() => call('timesheet_undo_batch', { p_actor: gate.actor, p_batch: batchId }))
    if ('error' in out) return out
    // The save's lines say which days; where they are comes from the undo's own line, since a store merge moves days after the save.
    const days = await auditRead<{ guard_id: string; work_date: string }[]>(() => createAdminClient()
      .from('timesheet_log').select('guard_id, work_date').eq('batch_id', batchId).eq('action', 'save').order('guard_id').order('work_date'))
    const first = days?.[0]
    const undone = first
      ? await auditRead<{ detachment_id: string; half_start: string }>(() => createAdminClient()
        .from('timesheet_log').select('detachment_id, half_start').eq('action', 'undo').eq('guard_id', first.guard_id)
        .eq('work_date', first.work_date).eq('old->>batch_id', batchId).order('id', { ascending: false }).limit(1).maybeSingle())
      : null
    await audit(AUDIT_ACTIONS.timesheet.undo, undone?.detachment_id ?? null, {
      batch_id: batchId,
      ...(days && undone ? { half_start: undone.half_start, days: days.map((d) => ({ guard_id: d.guard_id, work_date: d.work_date })) } : {}),
    })
    return { ok: true, data: { undone: out.data.undone ?? 0, store: await viewAfter(gate.actor, detachmentId, halfStart) } }
  },
)

// ---------------------------------------------------------------------------------------------------------------------------------------
// Shifts and orders

/** "Post was empty". 0 posts removes it. */
export const setEmptyPosts = withRateLimit(
  null,
  async (_user, detachmentId: string, halfStart: string, input: EmptyPostsInput): Promise<Painted> => {
    const gate = await gatedWriter()
    if ('error' in gate) return gate
    if (!isStoreHalf(detachmentId, halfStart) || !input || !inHalf(halfStart, input.date) || !isShift(input.shift)) return { error: RELOAD }
    const { date, shift, posts, shown, shownEmpty } = input
    if (!Number.isInteger(posts) || posts < 0 || posts > 100 || !isShiftShown(shown)) return { error: RELOAD }
    if (shownEmpty !== null && typeof shownEmpty !== 'string') return { error: RELOAD }
    if (!optional(input.reason, isReason) || !isNote(input.note)) return { error: RELOAD }
    const reason = posts ? (input.reason ?? null) : null
    const note = (posts && input.note?.trim()) || null
    if (posts && !reason) return { error: 'Pick a reason.' }
    if (reason === 'other' && !note) return { error: WRITE_IN_NOTE }

    const out = await press(async () => {
      const at = await readOne(gate.actor, detachmentId, halfStart)
      if (!at) return { error: CANNOT_CHANGE }
      // The shift's numbers do not move with this answer, so somebody else's is told apart by when it was saved.
      const emptyNow = at.state.shifts.find((s) => s.date === date && s.shift === shift)?.emptySavedAt ?? null
      if (!sameShift(shiftShown(at.state, date, shift), shown) || emptyNow !== shownEmpty) return { error: SHIFT_CHANGED }
      return call('timesheet_set_empty_posts', {
        p_actor: gate.actor, p_detachment: detachmentId, p_half_start: halfStart, p_stamp: at.read.stamp, p_work_date: date,
        p_shift: shift, p_posts: posts, p_reason: reason, p_note: note,
      })
    })
    if ('error' in out) return out
    await audit(AUDIT_ACTIONS.timesheet.empty_post, detachmentId, { work_date: date, shift, posts, reason })
    return { ok: true, data: { store: await viewAfter(gate.actor, detachmentId, halfStart) } }
  },
)

/** The shift lengths of a store with no order on file. Both null clears them. */
export const setNoOrder = withRateLimit(
  null,
  async (_user, detachmentId: string, halfStart: string, input: NoOrderInput): Promise<Painted> => {
    const gate = await gatedWriter()
    if ('error' in gate) return gate
    const length = (h: unknown) => h === null || (typeof h === 'number' && h >= 0.5 && h <= 24 && Number.isInteger(h * 2))
    if (!isStoreHalf(detachmentId, halfStart) || !input || !length(input.ds) || !length(input.ns)) return { error: RELOAD }
    const { ds, ns, print } = input
    if (typeof print !== 'string' || !isNote(input.reason)) return { error: RELOAD }

    const out = await press(async () => {
      const at = await readOne(gate.actor, detachmentId, halfStart)
      if (!at) return { error: CANNOT_CHANGE }
      if (printOf(at.state) !== print) return { error: LOOKS_DIFFERENT }
      return call('timesheet_set_no_order', {
        p_actor: gate.actor, p_detachment: detachmentId, p_half_start: halfStart, p_stamp: at.read.stamp, p_ds: ds, p_ns: ns,
        p_reason: input.reason?.trim() || null,
      })
    })
    if ('error' in out) return out
    await audit(AUDIT_ACTIONS.timesheet.no_order, detachmentId, { half_start: halfStart, ds, ns })
    return { ok: true, data: { store: await viewAfter(gate.actor, detachmentId, halfStart) } }
  },
)

// ---------------------------------------------------------------------------------------------------------------------------------------
// Guards added by hand

/** The picker's own pool: the client's stores and the half month, which leaves out a guard who is on leave for all of it. */
async function inGuardPool(read: StoreRead, guardId: string): Promise<boolean> {
  const admin = createAdminClient()
  const stores = await fetchAllRows<{ id: string }>(() =>
    admin.from('detachments').select('id').eq('client_id', read.facts.store.client_id))
  const pool = await loadDmcGuardPool(admin, {
    detachmentIds: stores.map((s) => s.id), periodStart: read.facts.half_start, periodEnd: read.facts.half_end,
  })
  if (pool.some((g) => g.id === guardId)) return true
  // The group's reliever (slot 5) may belong to another client.
  if (!read.offers.some((o) => o.slot === 5 && o.guard_id === guardId)) return false
  const { data, error } = await admin.from('employees').select('status').eq('id', guardId).maybeSingle()
  if (error) throw new Error('guard did not load', { cause: error })
  return data?.status === 'on_duty' || data?.status === 'borrowed'
}

export const addGuard = withRateLimit(
  null,
  async (_user, detachmentId: string, halfStart: string, input: AddGuardInput): Promise<Painted<{ id: string }>> => {
    const gate = await gatedWriter()
    if ('error' in gate) return gate
    if (!isStoreHalf(detachmentId, halfStart) || !input || !isUuid(input.guardId)) return { error: RELOAD }
    const { guardId, from, to } = input
    if (!inHalf(halfStart, from) || !inHalf(halfStart, to) || to < from) return { error: RELOAD }

    const out = await press(async () => {
      const at = await readOne(gate.actor, detachmentId, halfStart)
      if (!at) return { error: CANNOT_CHANGE }
      if (!(await inGuardPool(at.read, guardId))) return { error: replyText({ status: 'refused', why: 'not_in_pool' }) }
      return call('timesheet_add_guard', { p_actor: gate.actor, p_detachment: detachmentId, p_guard: guardId, p_from: from, p_to: to })
    })
    if ('error' in out) return out
    await audit(AUDIT_ACTIONS.timesheet.guard, detachmentId, { guard_id: guardId, from, to, change: 'add' })
    return { ok: true, data: { id: out.data.id!, store: await viewAfter(gate.actor, detachmentId, halfStart) } }
  },
)

/** `id` is the one addGuard answered with; the store and half month are only for the repaint. */
export const removeGuard = withRateLimit(
  null,
  async (_user, detachmentId: string, halfStart: string, id: string): Promise<Painted> => {
    const gate = await gatedWriter()
    if ('error' in gate) return gate
    if (!isStoreHalf(detachmentId, halfStart) || !isUuid(id)) return { error: RELOAD }
    id = id.toLowerCase()
    // Read before the call, which deletes the row. Only the guard, who never changes on a row: the history is indexed by guard.
    const row = await auditRead<{ guard_id: string }>(() => createAdminClient().from('timesheet_guards').select('guard_id').eq('id', id).maybeSingle())
    const out = await press(() => call('timesheet_remove_guard', { p_actor: gate.actor, p_id: id }))
    if ('error' in out) return out
    // The store and dates are those of the row the database deleted: a store merge or a longer stay can land just before the call.
    const line = row
      ? await auditRead<{ detachment_id: string; guard_id: string; from: string; to: string }>(() => createAdminClient()
        .from('timesheet_log').select('detachment_id, guard_id, from:old->>from_date, to:old->>to_date').eq('action', 'remove_guard')
        .eq('guard_id', row.guard_id).eq('old->>id', id).order('id', { ascending: false }).limit(1).maybeSingle())
      : null
    await audit(AUDIT_ACTIONS.timesheet.guard, line?.detachment_id ?? null, {
      added_id: id, change: 'remove', ...(line ? { guard_id: line.guard_id, from: line.from, to: line.to } : {}),
    })
    return { ok: true, data: { store: await viewAfter(gate.actor, detachmentId, halfStart) } }
  },
)

// ---------------------------------------------------------------------------------------------------------------------------------------
// Questions and answers

export const ask = withRateLimit(
  null,
  async (_user, detachmentId: string, halfStart: string, input: AskInput): Promise<Painted<{ request: string }>> => {
    const gate = await gatedWriter()
    if ('error' in gate) return gate
    if (!isStoreHalf(detachmentId, halfStart) || !input || !inHalf(halfStart, input.date)) return { error: RELOAD }
    const { kind, date, shownDay, shownShift } = input
    const guardId = input.guardId ?? null
    const shift = guardId ? null : (input.shift ?? null)
    if (!['two_stores', 'sent_up', 'over_order'].includes(kind) || !optional(input.reason, isReason) || !isNote(input.note)) {
      return { error: RELOAD }
    }
    if (guardId ? !isUuid(guardId) || kind === 'over_order' || !isDayShown(shownDay) : !isShift(shift) || kind === 'two_stores' || !isShiftShown(shownShift)) {
      return { error: RELOAD }
    }
    const reason = input.reason ?? null
    const note = input.note?.trim() || null
    if (kind === 'over_order' && !reason) return { error: 'Pick a reason.' }
    if (reason === 'other' && !note) return { error: WRITE_IN_NOTE }

    const out = await press(async () => {
      const at = await readOne(gate.actor, detachmentId, halfStart)
      if (!at) return { error: CANNOT_CHANGE }
      let p_over: ShiftTotal[] = []
      if (guardId) {
        const day = viewDay(at.read, at.state, guardId, date)
        if (!day) return { error: replyText({ status: 'refused', why: 'not_on_list' }) }
        const changed = changedSince(day, shownDay)
        if (changed) return { error: changed }
      } else {
        const now = shiftShown(at.state, date, shift!)
        if (!sameShift(now, shownShift)) return { error: SHIFT_CHANGED }
        if (kind === 'over_order') p_over = [{ work_date: date, shift: shift!, ...now }]
      }
      return call('timesheet_ask', {
        p_actor: gate.actor, p_detachment: detachmentId, p_half_start: halfStart, p_stamp: at.read.stamp, p_kind: kind, p_guard: guardId,
        p_work_date: date, p_shift: shift, p_reason: reason, p_note: note, p_over,
      })
    })
    if ('error' in out) return out
    await audit(AUDIT_ACTIONS.timesheet.ask, detachmentId, { kind, work_date: date, guard_id: guardId, shift, reason })
    return { ok: true, data: { request: out.data.request!, store: await viewAfter(gate.actor, detachmentId, halfStart) } }
  },
)

const NOT_ON_LIST = () => ({ error: replyText({ status: 'refused', why: 'not_on_list' }) })

/** Both stores of a two-store question, read at the same time, checked against what the page showed, then answered. */
async function answerOnce(actor: string, requestId: string, input: AnswerInput): Promise<Outcome> {
  const { detachmentId, halfStart, answer: code, shown, shownShift } = input
  const at = await readOne(actor, detachmentId, halfStart)
  if (!at) return { error: CANNOT_CHANGE }
  const q = at.read.facts.requests.find((r) => r.id === requestId && r.status !== 'answered')
  if (!q) return { reply: { status: 'changed' } }
  const home = q.detachment_id
  if (!home) return { error: CANNOT_CHANGE }
  if (!ANSWERS[q.kind].includes(code)) return { error: RELOAD }

  const other = q.kind === 'two_stores' ? q.other_detachment_id : null
  const reads = await loadTimesheetReads(actor, other ? [home, other] : [home], halfStart)
  const homeRead = reads.find((r) => r.detachment_id === home)
  // A store of a client without the page is in no read: nothing of it is shown, and it is never written.
  const otherRead = reads.find((r) => r.detachment_id === other)
  if (!homeRead) return { error: CANNOT_CHANGE }
  const now = new Date().toISOString()
  const homeState = storeState(homeRead, now)

  // The answerer decided on what the page showed, at both stores.
  if (code !== 'hold') {
    if (q.guard_id && q.work_date) {
      for (const read of otherRead ? [homeRead, otherRead] : [homeRead]) {
        const day = viewDay(read, read === homeRead ? homeState : storeState(read, now), q.guard_id, q.work_date)
        const showed = shown?.[read.detachment_id]
        if (!day && !showed) continue
        const changed = day ? changedSince(day, showed) : STORE_CHANGED
        if (changed) return { error: changed }
      }
    } else if (q.kind === 'repeat_fill') {
      if (printOf(homeState) !== input.print) return { error: LOOKS_DIFFERENT }
    } else if (!sameShift(shiftShown(homeState, q.work_date!, q.shift!), shownShift)) {
      return { error: SHIFT_CHANGED }
    }
  }

  let p_day: DayWrite | null = null
  let p_over: ShiftTotal[] = []
  if (code === 'here' || (code === 'done' && input.day)) {
    const asked = input.day!
    // The day is built as it will read once this question is answered: until then it waits.
    const open = { ...homeRead, facts: { ...homeRead.facts, requests: homeRead.facts.requests.filter((r) => r.id !== requestId) } }
    const openState = storeState(open, now)
    const guardId = q.guard_id ?? asked.guardId
    const current = viewDay(open, openState, guardId, q.work_date!)
    if (!current) return NOT_ON_LIST()
    const built = buildDays(openState, open, [{
      ...asked,
      guardId,
      date: q.work_date!,
      ...(code === 'here' ? { reason: 'two_stores' as const } : {}),
      // What the page showed of the asked guard is compared above, with the question still open.
      ...(q.guard_id ? { shown: { version: current.version ?? null, value: current.value! } } : {}),
    }])
    if ('error' in built) return built
    p_day = built.days[0]
    p_over = built.over
  }
  if (code === 'approve' && q.kind === 'over_order') {
    p_over = [{ work_date: q.work_date!, shift: q.shift!, ...shiftShown(homeState, q.work_date!, q.shift!) }]
  }

  return call('timesheet_answer', {
    p_actor: actor, p_request: requestId, p_stamp: homeRead.stamp, p_other_stamp: otherRead?.stamp ?? null, p_answer: code,
    p_day, p_over, p_note: input.note?.trim() || null,
  })
}

export const answer = withRateLimit(
  null,
  async (_user, requestId: string, input: AnswerInput): Promise<Painted> => {
    const gate = await gatedWriter()
    if ('error' in gate) return gate
    if (!isUuid(requestId) || !input || !isStoreHalf(input.detachmentId, input.halfStart) || !isNote(input.note)) return { error: RELOAD }
    const { day, halfStart, detachmentId, answer: code } = input
    if (code === 'here' && (!day || (day.choice !== 'ordered' && day.choice !== 'hours'))) return { error: RELOAD }
    if (day && !isIntent(halfStart, day)) return { error: RELOAD }
    if (!optional(input.shown, (v) => Object.values(v as Record<string, DayShown>).every(isDayShown))) return { error: RELOAD }

    const out = await press(() => answerOnce(gate.actor, requestId, input))
    if ('error' in out) return out
    await audit(AUDIT_ACTIONS.timesheet.answer, detachmentId, { request_id: requestId, answer: code, half_start: halfStart })
    return { ok: true, data: { store: await viewAfter(gate.actor, detachmentId, halfStart) } }
  },
)

/** "Take it back" decides no hours, so nothing of what was shown is sent: the request's id and no more (recheck R6). */
export const takeBack = withRateLimit(
  null,
  async (_user, requestId: string): Promise<Result<null>> => {
    const gate = await gatedWriter()
    if ('error' in gate) return gate
    if (!isUuid(requestId)) return { error: RELOAD }
    const out = await press(() => call('timesheet_take_back', { p_actor: gate.actor, p_request: requestId }))
    if ('error' in out) return out
    await audit(AUDIT_ACTIONS.timesheet.take_back, null, { request_id: requestId })
    return { ok: true, data: null }
  },
)

// ---------------------------------------------------------------------------------------------------------------------------------------
// The check

/** Store by store, each with the print it had when the box opened. One that cannot be checked does not stop the others. */
export const checkStores = withRateLimit(
  null,
  async (_user, stores: { id: string; print: string }[], halfStart: string): Promise<
    Result<{ results: { id: string; error: string | null }[] }>
  > => {
    const gate = await gatedWriter()
    if ('error' in gate) return gate
    if (typeof halfStart !== 'string' || !isHalfStart(halfStart) || !Array.isArray(stores) || !stores.length || stores.length > MAX_STORES) {
      return { error: RELOAD }
    }
    if (!stores.every((s) => s && isUuid(s.id) && typeof s.print === 'string')) return { error: RELOAD }

    const results: { id: string; error: string | null }[] = []
    for (const { id, print } of stores) {
      const out = await press(async () => {
        const at = await readOne(gate.actor, id, halfStart)
        if (!at) return { error: CANNOT_CHANGE }
        if (printOf(at.state) !== print) return { error: NOT_CHECKED_CHANGED }
        const built = buildCheck(at.state, at.read)
        if ('error' in built) return built
        return call('timesheet_check_store', {
          p_actor: gate.actor, p_detachment: id, p_half_start: halfStart, p_stamp: at.read.stamp, p_days: built.days, p_orders: built.orders,
        })
      })
      if (!('error' in out)) await audit(AUDIT_ACTIONS.timesheet.check, id, { half_start: halfStart, saved: out.data.saved ?? 0 })
      results.push({ id, error: 'error' in out ? out.error : null })
    }
    return { ok: true, data: { results } }
  },
)

/** `checkedAt` is the signature on the page (`period.at`), so a late retry cannot take a newer one. */
export const openAgain = withRateLimit(
  null,
  async (_user, detachmentId: string, halfStart: string, checkedAt: string, reason: string): Promise<Painted> => {
    const gate = await gatedWriter()
    if ('error' in gate) return gate
    if (!isStoreHalf(detachmentId, halfStart) || typeof checkedAt !== 'string' || typeof reason !== 'string') return { error: RELOAD }
    const why = reason.trim()
    if (!why || why.length > NOTE_MAX) return { error: 'Say why, in 200 characters or fewer.' }

    const out = await press(async () => {
      const at = await readOne(gate.actor, detachmentId, halfStart)
      if (!at) return { error: CANNOT_CHANGE }
      const period = at.read.facts.period
      if (period?.status !== 'checked' || period.checked_at !== checkedAt) return { error: STORE_CHANGED }
      return call('timesheet_open_again', {
        p_actor: gate.actor, p_detachment: detachmentId, p_half_start: halfStart, p_stamp: at.read.stamp, p_reason: why,
      })
    })
    if ('error' in out) return out
    await audit(AUDIT_ACTIONS.timesheet.open_again, detachmentId, { half_start: halfStart })
    return { ok: true, data: { store: await viewAfter(gate.actor, detachmentId, halfStart) } }
  },
)

// ---------------------------------------------------------------------------------------------------------------------------------------
// Copy for the sheet

type Copyable = { read: StoreRead; state: StoreState }

/** A fresh read of a store that can be copied now: the viewer writes it, it reads Checked and nobody types it by hand to compare. */
async function readCopyable(actor: string, detachmentId: string, halfStart: string): Promise<Copyable | { why: string } | null> {
  const at = await readOne(actor, detachmentId, halfStart)
  if (!at || !at.read.can_write) return null
  if (at.state.status !== 'checked') return { why: 'not_checked' }
  return (await loadCompare(detachmentId)) ? { why: 'compare_store' } : at
}

export const openCopy = withRateLimit(
  null,
  async (_user, detachmentId: string, halfStart: string): Promise<Result<CopyBoxData>> => {
    const gate = await gatedWriter()
    if ('error' in gate) return gate
    if (!isStoreHalf(detachmentId, halfStart)) return { error: RELOAD }
    try {
      const at = await readCopyable(gate.actor, detachmentId, halfStart)
      if (!at) return { error: CANNOT_CHANGE }
      if ('why' in at) return { error: replyText({ status: 'refused', why: at.why }) }
      const lines = linesOf(at.state)
      return {
        ok: true,
        data: {
          dates: at.state.dates,
          lines: lines.map((l) => ({ guardId: l.guardId, name: at.read.names[l.guardId] ?? '', print: copyPrint([l], copyLine(l)) })),
          print: copyPrint(lines, copyStore(at.state)),
        },
      }
    } catch (error) {
      console.error('[timesheet] store did not load to copy', { detachmentId, error })
      return { error: DID_NOT_LOAD }
    }
  },
)

/** The only place the text leaves the server (recheck R2). `guardId` null is the whole store; `print` is the box's own. */
export const takeCopy = withRateLimit(
  null,
  async (_user, detachmentId: string, halfStart: string, guardId: string | null, print: string): Promise<Result<{ text: string }>> => {
    const gate = await gatedWriter()
    if ('error' in gate) return gate
    if (!isStoreHalf(detachmentId, halfStart) || (guardId !== null && !isUuid(guardId)) || typeof print !== 'string') {
      return { error: RELOAD }
    }
    try {
      const at = await readCopyable(gate.actor, detachmentId, halfStart)
      if (!at) return { error: CANNOT_CHANGE }
      if ('why' in at) return { error: NOTHING_COPIED }
      const lines = linesOf(at.state).filter((l) => guardId === null || l.guardId === guardId)
      const text = guardId === null ? copyStore(at.state) : lines.map(copyLine).join('\n')
      return copyPrint(lines, text) === print ? { ok: true, data: { text } } : { error: NOTHING_COPIED }
    } catch (error) {
      console.error('[timesheet] store did not load to copy', { detachmentId, error })
      return { error: DID_NOT_LOAD }
    }
  },
)

/** `print` is always the store print openCopy answered, never a fresh one (Fable 2). */
export const markCopied = withRateLimit(
  null,
  async (_user, detachmentId: string, halfStart: string, print: string): Promise<Painted> => {
    const gate = await gatedWriter()
    if ('error' in gate) return gate
    if (!isStoreHalf(detachmentId, halfStart) || typeof print !== 'string' || !print) return { error: RELOAD }
    const out = await press(async () => {
      const at = await readCopyable(gate.actor, detachmentId, halfStart)
      if (!at) return { error: CANNOT_CHANGE }
      if ('why' in at || copyPrint(linesOf(at.state), copyStore(at.state)) !== print) return { error: NOT_MARKED }
      return call('timesheet_mark_copied', {
        p_actor: gate.actor, p_detachment: detachmentId, p_half_start: halfStart, p_stamp: at.read.stamp, p_print: print,
      })
    })
    if ('error' in out) return out
    await audit(AUDIT_ACTIONS.timesheet.copy, detachmentId, { half_start: halfStart })
    return { ok: true, data: { store: await viewAfter(gate.actor, detachmentId, halfStart) } }
  },
)

/** A store typed by hand to compare has no Copy. The database lets only the head SA and head office say which. */
export const setCompareStore = withRateLimit(
  null,
  async (_user, detachmentId: string, on: boolean): Promise<Result<{ compare: boolean }>> => {
    const gate = await gatedWriter()
    if ('error' in gate) return gate
    if (!isUuid(detachmentId) || typeof on !== 'boolean') return { error: RELOAD }
    const out = await press(() => call('timesheet_set_compare_store', { p_actor: gate.actor, p_detachment: detachmentId, p_on: on }))
    if ('error' in out) return out
    await audit(AUDIT_ACTIONS.timesheet.compare, detachmentId, { on })
    return { ok: true, data: { compare: on } }
  },
)
