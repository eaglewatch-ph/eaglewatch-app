// One stored form for photo and video links: the job behind app/api/cron/convert-media-links. The database does the rewriting
// (media_links_convert_batch / media_links_restore_batch, one short transaction per batch, the old value kept); this file only
// decides what to call. The decisions are pure and sit above the calls.
//
// SWITCHES (notification_registry 'admin', both seeded off; 'missing' counts as off, a read error fails the run). In this order:
//   both on        -> nothing is done, and the run says why
//   restore on     -> gates, restore batches; a full pass that restores 0 and skips 0 clears the two file lists
//   conversion on  -> gates, the 'before' file list once, convert batches in scope order; a full pass that converts 0 and skips 0
//                     takes the 'after' list once; from then on the run only reports, and is degraded if links that can be
//                     converted are in the old form again (an undo that was not finished)
//   neither        -> the report only (healthy skip)
// GATES for both writing modes: the unused-file clean-up is off, and was switched off at least 10 minutes ago (it reads its switch
// once, at its start, so a removal let in just before may still be running); and no old link form sits in a column this job does
// not cover. All three switches are read again before every batch, before the 'after' list and before the lists are cleared: a run
// that may no longer write ends there.

import { claimPass } from '@/lib/cron-health/pass-claim'
import { ORPHAN_CLEANUP_KIND } from '@/lib/storage/retire-orphans'
import { readStorageSwitch, type StorageSwitch } from '@/lib/storage/storage-switch'

/** Service-role client, untyped at the boundary like every cron (the generated Database type is stale — see CLAUDE.md). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AdminClient = any

export const MEDIA_CONVERSION_KIND = 'storage.media_link_conversion'
export const MEDIA_RESTORE_KIND = 'storage.media_link_restore'
export const BATCH_SIZE = 500
export const MIN_BATCH_SIZE = 50
/** A batch slower than this halves the next one (the database cancels a call at 8 s). */
export const SLOW_BATCH_MS = 2000
export const BATCH_PAUSE_MS = 250
/** No new batch starts after this long (the route's maxDuration is 300 s); a later run continues. */
export const RUN_BUDGET_MS = 240_000
export const CLEANUP_OFF_MIN_MS = 10 * 60_000
export const RUN_CLAIM_KEY = 'storage.media_link_conversion.claim'
/** The latest run's answer (counts only), or for a run that threw a short failed note with the message it threw (table and column names,
 *  counts, database codes), so it can be read after the run: the route's own answer goes to the scheduler alone. */
export const LAST_RUN_KEY = 'storage.media_link_conversion.last_run'
/** Longer than the route's maxDuration (a live run is never taken over), shorter than the 10-minute schedule. */
const RUN_CLAIM_TTL_MS = 6 * 60_000

// ---------------------------------------------------------------------------------------------------------------------------------
// Decisions (pure)

export type Mode = 'both' | 'restore' | 'convert' | 'report'

export function modeFor(conversion: StorageSwitch, restore: StorageSwitch): Mode {
  if (restore === 'on') return conversion === 'on' ? 'both' : 'restore'
  return conversion === 'on' ? 'convert' : 'report'
}

/** Why a run may not write (any more). `wait` = not a fault, nobody has to fix anything. */
export interface Refusal {
  reason: string
  wait: boolean
}

/** Why the clean-up switch row forbids writing now, or null.
 *  `nowMs` is the app server's clock, the same kind of clock that stamps updated_at when the switch is toggled in Settings. */
export function cleanupRefusal(
  row: { enabled?: unknown; updated_at?: unknown } | null,
  nowMs: number,
): Refusal | null {
  if (!row) return { reason: 'The switch of the unused-file clean-up is missing, so links are not changed.', wait: false }
  if (row.enabled !== false) return { reason: 'The unused-file clean-up is still on, so links are not changed. Switch it off first.', wait: false }
  const offSince = typeof row.updated_at === 'string' ? Date.parse(row.updated_at) : Number.NaN
  if (Number.isNaN(offSince)) return { reason: 'When the unused-file clean-up was switched off cannot be read, so links are not changed.', wait: false }
  if (nowMs - offSince < CLEANUP_OFF_MIN_MS) {
    return { reason: 'The unused-file clean-up was switched off less than 10 minutes ago; a later run goes on.', wait: true }
  }
  return null
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The database's answers, parsed strictly: a field that is not what this job expects fails the run (never read as 0 or "not taken").

const unexpected = (what: string) => new Error(`${what}: the database answered in a shape this job does not expect.`)

function object(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw unexpected(what)
  return v as Record<string, unknown>
}

function count(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw unexpected(what)
  return v
}

function text(v: unknown, what: string): string {
  if (typeof v !== 'string' || v === '') throw unexpected(what)
  return v
}

const COUNT_KEYS = ['app_form', 'old_form', 'unreadable', 'drops_name', 'no_file', 'in_ledger'] as const

export interface Report {
  columns: Record<string, unknown>[]
  totals: Record<string, unknown>
  out_of_scope_old_form: number
  backup_rows: number
  lists: { before: number | null; after: number | null }
}

function parseReport(data: unknown): Report {
  const what = 'The conversion report'
  const r = object(data, what)
  if (!Array.isArray(r.columns)) throw unexpected(what)
  const columns = r.columns.map((c) => {
    const col = object(c, what)
    text(col.table, what)
    text(col.column, what)
    if (typeof col.in_scope !== 'boolean') throw unexpected(what)
    for (const k of COUNT_KEYS) count(col[k], what)
    return col
  })
  const totals = object(r.totals, what)
  for (const k of COUNT_KEYS) count(totals[k], what)
  const lists = object(r.lists, what)
  const listSize = (v: unknown) => (v === null ? null : count(v, what))
  return {
    columns,
    totals,
    out_of_scope_old_form: count(r.out_of_scope_old_form, what),
    backup_rows: count(r.backup_rows, what),
    lists: { before: listSize(lists.before), after: listSize(lists.after) },
  }
}

interface Pair {
  ord: number
  table: string
  column: string
}

function parseScope(data: unknown): Pair[] {
  const what = 'The conversion scope'
  // An empty scope would read as a finished pass and take the 'after' list with nothing converted.
  if (!Array.isArray(data) || data.length === 0) throw unexpected(what)
  return data
    .map((d) => {
      const row = object(d, what)
      return { ord: count(row.ord, what), table: text(row.table_name, what), column: text(row.column_name, what) }
    })
    .sort((a, b) => a.ord - b.ord)
}

type WriteMode = 'convert' | 'restore'

const BATCH = {
  convert: { rpc: 'media_links_convert_batch', done: 'converted', other: 'left_unreadable' },
  restore: { rpc: 'media_links_restore_batch', done: 'restored', other: 'edited_since' },
} as const

function parseBatch(data: unknown, mode: WriteMode) {
  const what = `The ${mode} batch`
  const r = object(data, what)
  if (typeof r.more !== 'boolean') throw unexpected(what)
  return {
    done: count(r[BATCH[mode].done], what),
    skipped: count(r.skipped_locked, what),
    other: count(r[BATCH[mode].other], what),
    lastId: r.last_id === null ? null : text(r.last_id, what),
    more: r.more,
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Calls

async function call(sb: AdminClient, fn: string, args?: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await sb.rpc(fn, args)
  if (error) {
    console.error('[media-links] database call failed', { action: fn, code: error.code ?? 'unknown', error })
    throw new Error(`${fn} failed (database code ${error.code ?? 'unknown'}).`)
  }
  return data
}

const readReport = async (sb: AdminClient) => parseReport(await call(sb, 'media_links_conversion_report'))
const takeList = async (sb: AdminClient, label: 'before' | 'after') =>
  count(await call(sb, 'media_link_cleanup_snapshot', { p_label: label }), 'The file list')

async function readCleanupRow(sb: AdminClient): Promise<{ enabled?: unknown; updated_at?: unknown } | null> {
  const { data, error } = await sb.from('notification_registry').select('enabled, updated_at')
    .eq('source', 'admin').eq('key', ORPHAN_CLEANUP_KIND).maybeSingle()
  if (error) throw new Error('The switch of the unused-file clean-up could not be read, so nothing is changed.')
  return data
}

const BOTH_ON = 'The conversion switch and the restore switch are both on, so nothing is done. Switch one of them off.'

const readMode = async (sb: AdminClient) =>
  modeFor(await readStorageSwitch(sb, MEDIA_CONVERSION_KIND), await readStorageSwitch(sb, MEDIA_RESTORE_KIND))

const cleanupGate = async (sb: AdminClient, now: () => number) => cleanupRefusal(await readCleanupRow(sb), now())

interface RunContext {
  sb: AdminClient
  now: () => number
  sleep: (ms: number) => Promise<void>
  startedAt: number
  runId: string
}

/** Asked again right before each write: the switches may have been changed since the run started. */
async function refusalNow(ctx: RunContext, mode: WriteMode): Promise<Refusal | null> {
  const current = await readMode(ctx.sb)
  if (current === 'both') return { reason: BOTH_ON, wait: false }
  if (current !== mode) {
    return { reason: `The ${mode === 'convert' ? 'conversion' : 'restore'} switch was turned off during the run, so it ends here.`, wait: true }
  }
  return cleanupGate(ctx.sb, ctx.now)
}

/** One pass over every pair from its first page. `complete` is false when the time budget or a changed switch (`refusal`) ended it.
 *  The first failure throws. */
async function runPass(ctx: RunContext, mode: WriteMode, pairs: Pair[]) {
  const total = { done: 0, skipped: 0, other: 0 }
  let size = BATCH_SIZE
  let calls = 0
  const end = (complete: boolean, refusal: Refusal | null = null) => ({ ...total, complete, refusal })
  for (const { table, column } of pairs) {
    let after: string | null = null // from the start
    for (;;) {
      if (ctx.now() - ctx.startedAt >= RUN_BUDGET_MS) return end(false)
      if (calls++ > 0) await ctx.sleep(BATCH_PAUSE_MS)
      let startedMs: number
      let batch: ReturnType<typeof parseBatch>
      try {
        const refusal = await refusalNow(ctx, mode)
        if (refusal) return end(false, refusal)
        startedMs = ctx.now()
        batch = parseBatch(await call(ctx.sb, BATCH[mode].rpc, {
          p_table: table, p_column: column, p_after: after, p_limit: size, ...(mode === 'convert' ? { p_run_id: ctx.runId } : {}),
        }), mode)
        // A page that does not move on would be asked for until the time budget ends.
        if (batch.more && (batch.lastId === null || batch.lastId === after)) throw unexpected(`The ${mode} batch`)
      } catch (e) {
        console.error('[media-links] batch failed, run stopped', { table, runId: ctx.runId, count: total.done, error: e })
        throw new Error(`Stopped at ${table}.${column} after ${total.done} row(s) ${mode === 'convert' ? 'converted' : 'restored'} in this run: ${(e as Error).message}`)
      }
      total.done += batch.done
      total.skipped += batch.skipped
      total.other += batch.other
      if (ctx.now() - startedMs > SLOW_BATCH_MS) size = Math.max(MIN_BATCH_SIZE, Math.floor(size / 2))
      if (!batch.more) break
      after = batch.lastId as string
    }
  }
  return end(true)
}

async function convertRun(ctx: RunContext, report: Report): Promise<Record<string, unknown>> {
  if (report.lists.after !== null) {
    // Only values that can be converted: an unreadable one is not in old_form.
    const oldAgain = report.columns.reduce((n, c) => n + (c.in_scope ? (c.old_form as number) : 0), 0)
    if (oldAgain > 0) {
      return refused('convert', `An undo was started and not finished: ${oldAgain} link(s) are in the old form again. Finish the undo first (conversion switch off, restore switch on), then convert again.`)
    }
    return { skipped: true, mode: 'convert', reason: "The conversion is finished (the 'after' list is taken), so the run only reports.", report }
  }
  const pairs = parseScope(await call(ctx.sb, 'media_link_conversion_scope'))
  const beforeList = report.lists.before === null ? await takeList(ctx.sb, 'before') : null
  const pass = await runPass(ctx, 'convert', pairs)
  let refusal = pass.refusal
  let afterList: number | null = null
  if (pass.complete && pass.done === 0 && pass.skipped === 0) {
    refusal = await refusalNow(ctx, 'convert')
    if (!refusal) afterList = await takeList(ctx.sb, 'after')
  }
  return {
    ...(pass.done === 0 && beforeList === null && afterList === null ? { skipped: true } : {}),
    mode: 'convert',
    run_id: ctx.runId,
    converted: pass.done,
    skipped_locked: pass.skipped,
    left_unreadable: pass.other,
    truncated: !pass.complete && !pass.refusal,
    before_list: beforeList,
    after_list: afterList,
    ...(refusal ? why(refusal) : {}),
  }
}

async function restoreRun(ctx: RunContext, report: Report): Promise<Record<string, unknown>> {
  const pairs = parseScope(await call(ctx.sb, 'media_link_conversion_scope'))
  const pass = await runPass(ctx, 'restore', pairs)
  const listsTaken = report.lists.before !== null || report.lists.after !== null
  let refusal = pass.refusal
  let cleared: number | null = null
  if (pass.complete && pass.done === 0 && pass.skipped === 0 && listsTaken) {
    refusal = await refusalNow(ctx, 'restore')
    if (!refusal) cleared = count(await call(ctx.sb, 'media_link_cleanup_lists_clear'), 'Clearing the file lists')
  }
  return {
    ...(pass.done === 0 && cleared === null ? { skipped: true } : {}),
    mode: 'restore',
    run_id: ctx.runId,
    restored: pass.done,
    skipped_locked: pass.skipped,
    edited_since: pass.other,
    truncated: !pass.complete && !pass.refusal,
    lists_cleared: cleared,
    ...(refusal ? why(refusal) : {}),
  }
}

/** The payload fields of a run that may not write (any more): a fault someone has to fix also shows on Cron Health. */
const why = ({ reason, wait }: Refusal) => ({ reason, ...(wait ? {} : { degraded: true, degraded_detail: reason }) })
/** A run that may not go on although a switch asks for it: nothing written. */
const refused = (mode: Mode, reason: string) => ({ skipped: true, mode, ...why({ reason, wait: false }) })

interface RunOptions {
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  runId?: string
}

/** The cron's whole run: returns its payload, throws on a failure. */
export async function runMediaLinkJob(sb: AdminClient, opts: RunOptions = {}): Promise<Record<string, unknown>> {
  let result: Record<string, unknown>
  try {
    result = await decideAndRun(sb, opts)
  } catch (e) {
    // Batches of this run may have committed, so an earlier run's note must not stay as the latest.
    await saveLastRun(sb, { failed: true, reason: e instanceof Error ? e.message : 'unknown error' })
    throw e
  }
  await saveLastRun(sb, result)
  return result
}

/** Never throws: a note that cannot be saved must not turn a finished run into a failure, or hide why a run stopped. */
async function saveLastRun(sb: AdminClient, note: Record<string, unknown>): Promise<void> {
  try {
    const at = new Date().toISOString()
    const { error } = await sb.from('app_settings')
      .upsert({ key: LAST_RUN_KEY, value: JSON.stringify({ at, ...note }), updated_at: at }, { onConflict: 'key' })
    if (error) console.error('[media-links] the run result was not saved', { code: error.code ?? 'unknown', error })
  } catch (e) {
    console.error('[media-links] the run result was not saved', { error: e })
  }
}

async function decideAndRun(sb: AdminClient, opts: RunOptions): Promise<Record<string, unknown>> {
  const now = opts.now ?? Date.now
  const startedAt = now()
  const mode = await readMode(sb)
  if (mode === 'report') return { skipped: true, mode, reason: 'Both switches are off, so the run only reports.', report: await readReport(sb) }
  if (mode === 'both') return refused(mode, BOTH_ON)

  const gate = await cleanupGate(sb, now)
  if (gate) return { skipped: true, mode, ...why(gate) }

  // One run at a time. Claimed before the report is read, so the run that goes on reads fresh state.
  const release = await claimPass(sb, RUN_CLAIM_KEY, RUN_CLAIM_TTL_MS, 'throw')
  if (!release) return { skipped: true, mode, reason: 'Another run is still working, so this one does nothing.' }
  try {
    const report = await readReport(sb)
    if (report.out_of_scope_old_form > 0) {
      return refused(mode, `${report.out_of_scope_old_form} link(s) in an old form are in a column this job does not cover, so nothing is changed.`)
    }
    const ctx: RunContext = {
      sb, now, startedAt,
      sleep: opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      runId: opts.runId ?? crypto.randomUUID(),
    }
    return mode === 'restore' ? await restoreRun(ctx, report) : await convertRun(ctx, report)
  } finally {
    await release()
  }
}
