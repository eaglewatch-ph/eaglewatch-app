// Imports whose save stopped halfway: status still 'preview' but commit_plan is
// set, i.e. commitDoc201Import ran its first attempt (the plan is stored before
// any write) and never reached the status flip. Writes may be partly landed.
//
// A plain module, NOT part of actions.ts: every export of a 'use server' file is
// a remotely callable endpoint, and these helpers take a service-role client.
// Callers (the import page, parseDoc201Import, commitDoc201Import) have already
// passed their own section gate.
import type { createAdminClient } from '@/lib/supabase/admin'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

type Admin = ReturnType<typeof createAdminClient>

/**
 * Commit lease: a claim younger than this means a commit is running right now.
 * It must stay well above the server-action `maxDuration` of the dashboard
 * (app/dashboard/layout.tsx: 60 s): a commit that outlives its lease could be
 * taken over while its writes are still going, and a stale writer must be dead
 * (killed by the platform) before the lease lets another attempt in.
 */
export const DOC201_COMMIT_LEASE_MINUTES = 10
const COMMIT_LEASE_MS = DOC201_COMMIT_LEASE_MINUTES * 60_000

/**
 * What the page can safely offer for a batch that has a stored plan:
 * - saving: a commit claimed it within the lease, so it is most likely still
 *   running; Finish would race it. Nothing to do but wait.
 * - superseded: a newer import was committed after this one stopped; finishing
 *   it would write older expiries over the newer ones. Discard is the way out.
 * - stopped: the commit died halfway; Finish replays the plan.
 */
export type Doc201UnfinishedState = 'saving' | 'superseded' | 'stopped'

/** The newer committed import a superseded batch points at. */
export interface Doc201NewerImport {
  sourceFilename: string
  fileDate: string | null
}

/** Plain data for the page → client boundary. */
export interface Doc201UnfinishedImport {
  importId: string
  sourceFilename: string
  fileDate: string | null
  /** created_at (ISO instant) — when the upload was staged. */
  startedAt: string
  /**
   * `commit_started_at ?? created_at`: the start of the last attempt that still
   * holds a claim, else when the upload was staged. A handled failure clears the
   * claim (actions.ts), so this is "unfinished since AT LEAST then", never "it
   * stopped exactly N hours ago" — word it "started …" / "unfinished for over …".
   */
  unfinishedSince: string
  recordsCreated: number
  recordsUpdated: number
  /** Absent = 'stopped'. Set by the loader; mapUnfinishedRows only maps columns. */
  state?: Doc201UnfinishedState
  /** state 'saving': the commit claim instant (ISO). */
  savingSince?: string | null
  /** state 'superseded': the newer committed import. */
  supersededBy?: Doc201NewerImport | null
  /** Set by the import page (server clock): the age of `startedAt`, e.g. "3 hours ago". */
  ageLabel?: string
}

/** The columns every unfinished read selects: never parsed_payload or the whole commit_plan. */
const UNFINISHED_SELECT = 'id, source_filename, file_date, created_at, commit_started_at, diffStats:commit_plan->diffStats'

/** The columns supersession needs from a committed batch. */
const COMMITTED_REF_SELECT = 'id, source_filename, file_date, imported_at'

/** One batch per row of the page list; far above the one or two that can exist. */
const UNFINISHED_LIST_CAP = 20

/** Committed batches read to decide supersession (newest first). */
const COMMITTED_REF_CAP = 100

/**
 * Which previews count as unfinished: a stored plan (writes may have landed),
 * OR a live claim with no plan yet (a first attempt that has claimed but not
 * staged — it is still diffing against the register, so another import must
 * wait for it). A claim older than the lease with no plan staged nothing and is
 * not unfinished.
 */
function unfinishedFilter(): string {
  const staleBefore = new Date(Date.now() - COMMIT_LEASE_MS).toISOString()
  return `commit_plan.not.is.null,commit_started_at.gte.${staleBefore}`
}

export function mapUnfinishedRows(data: unknown): Doc201UnfinishedImport[] {
  if (!Array.isArray(data)) return []
  return data.map((r: any) => ({
    importId: String(r.id),
    sourceFilename: typeof r.source_filename === 'string' && r.source_filename ? r.source_filename : 'the 201 list',
    fileDate: typeof r.file_date === 'string' ? r.file_date : null,
    startedAt: String(r.created_at),
    unfinishedSince: typeof r.commit_started_at === 'string' && r.commit_started_at ? r.commit_started_at : String(r.created_at),
    recordsCreated: Number(r.diffStats?.recordsCreated ?? 0),
    recordsUpdated: Number(r.diffStats?.recordsUpdated ?? 0),
  }))
}

/** A committed batch, reduced to what supersession needs. */
export interface Doc201CommittedRef {
  sourceFilename: string | null
  fileDate: string | null
  importedAt: string
}

export function mapCommittedRefs(data: unknown): Doc201CommittedRef[] {
  if (!Array.isArray(data)) return []
  return data.flatMap((r: any) =>
    typeof r?.imported_at === 'string'
      ? [{
          sourceFilename: typeof r.source_filename === 'string' && r.source_filename ? r.source_filename : null,
          fileDate: typeof r.file_date === 'string' ? r.file_date : null,
          importedAt: r.imported_at,
        }]
      : [],
  )
}

export interface Doc201StuckBatch {
  fileDate: string | null
  createdAt: string
  commitStartedAt: string | null
}

export interface Doc201Classification {
  state: Doc201UnfinishedState
  savingSince: string | null
  supersededBy: Doc201NewerImport | null
}

/**
 * Pure: classify one batch that has a stored plan. A live claim wins over
 * supersession (a running commit must be left alone either way). Superseded =
 * a committed batch saved AFTER this one was staged whose as-of date is the
 * same or later (any later commit counts when this batch has no as-of date).
 */
export function classifyUnfinished(
  stuck: Doc201StuckBatch,
  committed: readonly Doc201CommittedRef[],
  nowMs: number,
): Doc201Classification {
  const claimMs = stuck.commitStartedAt ? Date.parse(stuck.commitStartedAt) : NaN
  // The claim query treats only a claim STRICTLY older than the lease as
  // abandoned, so exactly-at-the-lease still counts as saving.
  if (Number.isFinite(claimMs) && claimMs >= nowMs - COMMIT_LEASE_MS) {
    return { state: 'saving', savingSince: stuck.commitStartedAt, supersededBy: null }
  }
  const createdMs = Date.parse(stuck.createdAt)
  let newest: Doc201CommittedRef | null = null
  if (Number.isFinite(createdMs)) {
    for (const c of committed) {
      const importedMs = Date.parse(c.importedAt)
      if (!Number.isFinite(importedMs) || importedMs <= createdMs) continue
      if (stuck.fileDate !== null && (c.fileDate === null || c.fileDate < stuck.fileDate)) continue
      if (newest === null || importedMs > Date.parse(newest.importedAt)) newest = c
    }
  }
  if (newest) {
    return {
      state: 'superseded',
      savingSince: null,
      supersededBy: { sourceFilename: newest.sourceFilename ?? 'the 201 list', fileDate: newest.fileDate },
    }
  }
  return { state: 'stopped', savingSince: null, supersededBy: null }
}

/**
 * Committed batches saved after `afterIso`, for supersession. Selects only the
 * four small columns — never parsed_payload or stats.
 */
export async function readCommittedAfter(
  admin: Admin,
  afterIso: string,
): Promise<{ refs: Doc201CommittedRef[]; failed: boolean }> {
  const { data, error } = await (admin as any)
    .from('doc201_import_batches')
    .select(COMMITTED_REF_SELECT)
    .eq('status', 'committed')
    .gt('imported_at', afterIso)
    .order('imported_at', { ascending: false })
    .limit(COMMITTED_REF_CAP)
  if (error) {
    console.error('[doc201 import] committed batches read failed', { error })
    return { refs: [], failed: true }
  }
  return { refs: mapCommittedRefs(data), failed: false }
}

export function unfinishedImportBlockMessage(sourceFilename: string): string {
  return `An earlier import (${sourceFilename}) stopped halfway. Finish it first (the Finish import button on this page), then upload this file again.`
}

export function unfinishedImportSavingMessage(sourceFilename: string, startedAtIso: string | null): string {
  const when = startedAtIso ? ` (started ${formatPhtDateTime(startedAtIso, 'medium')})` : ''
  return `Another import (${sourceFilename}) is still saving${when}. Wait a few minutes, then reload the page and upload this file again.`
}

export const UNFINISHED_CHECK_FAILED =
  'Could not check for an unfinished import. Nothing has been saved — please try again.'

/** Map raw unfinished rows and tag each with its state; shared by both readers so they cannot drift. */
function classifyUnfinishedRows(data: unknown, refs: readonly Doc201CommittedRef[], nowMs: number): Doc201UnfinishedImport[] {
  const rows = mapUnfinishedRows(data)
  return rows.map((row, i) => {
    const raw = (data as any[])[i]
    const c = classifyUnfinished(
      { fileDate: row.fileDate, createdAt: row.startedAt, commitStartedAt: typeof raw?.commit_started_at === 'string' ? raw.commit_started_at : null },
      refs,
      nowMs,
    )
    return { ...row, state: c.state, savingSince: c.savingSince, supersededBy: c.supersededBy }
  })
}

/**
 * Unfinished imports, oldest first, for the import page.
 *
 * Includes a claimed-but-not-yet-staged first attempt (shown as saving).
 * Selects ONLY `commit_plan->diffStats`: commit_plan holds every row write of the
 * import (11k rows, several MB), and parsed_payload is bigger still. A read
 * failure degrades to [] — the notice is a convenience, and the server-side guard
 * below still blocks a new import. A failed supersession read degrades to
 * 'stopped' rows (the pre-existing Finish behaviour).
 */
export async function loadUnfinishedDoc201Imports(admin: Admin): Promise<Doc201UnfinishedImport[]> {
  const { data, error } = await (admin as any)
    .from('doc201_import_batches')
    .select(UNFINISHED_SELECT)
    .eq('status', 'preview')
    .or(unfinishedFilter())
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(UNFINISHED_LIST_CAP)
  if (error) {
    console.error('[doc201 import] unfinished imports read failed', { error })
    return []
  }
  const rows = mapUnfinishedRows(data)
  if (rows.length === 0) return rows
  // Oldest first, so the first row's created_at bounds every batch's lookup.
  const { refs } = await readCommittedAfter(admin, rows[0].startedAt)
  return classifyUnfinishedRows(data, refs, Date.now())
}

/**
 * EVERY unfinished import, oldest first — for the hourly heads-up cron, which
 * must not miss a batch behind a cap. Unlike the page loader it never degrades:
 * any read error (a later page, or the supersession read) THROWS, because a
 * partial list would silently drop batches and a missing supersession read
 * would mislabel superseded rows as stopped. Same filter, small columns and
 * classifier as the page loader. Order is created_at, then id (fetchAllRows'
 * tiebreak) so paging is stable.
 */
export async function readAllUnfinishedDoc201Imports(admin: Admin): Promise<Doc201UnfinishedImport[]> {
  // One cutoff for every page: the lease boundary must not drift between pages.
  const filter = unfinishedFilter()
  const data = await fetchAllRows<any>(() =>
    (admin as any)
      .from('doc201_import_batches')
      .select(UNFINISHED_SELECT)
      .eq('status', 'preview')
      .or(filter)
      .order('created_at', { ascending: true }),
  )
  if (data.length === 0) return []
  // Oldest first, so the first row's created_at bounds every batch's lookup.
  const oldest = String(data[0].created_at)
  const refs = mapCommittedRefs(
    await fetchAllRows<any>(() =>
      (admin as any)
        .from('doc201_import_batches')
        .select(COMMITTED_REF_SELECT)
        .eq('status', 'committed')
        .gt('imported_at', oldest)
        .order('imported_at', { ascending: false }),
    ),
  )
  return classifyUnfinishedRows(data, refs, Date.now())
}

/**
 * "3 hours ago" for the Finish row, appended to its existing "started <date>"
 * text. Pass the SAME instant that text shows (created_at), so the row can never
 * carry two different start times. Pure: the caller supplies the clock (the page
 * uses getRequestNow, so no clock reads in a client render). Under a minute reads
 * "just now". "" for an unparseable instant.
 */
export function unfinishedAgeLabel(sinceIso: string, nowMs: number): string {
  const sinceMs = Date.parse(sinceIso)
  if (!Number.isFinite(sinceMs)) return ''
  const mins = Math.floor(Math.max(0, nowMs - sinceMs) / 60_000)
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'} ago`
  return mins < 1 ? 'just now'
    : mins < 60 ? plural(mins, 'minute')
    : mins < 24 * 60 ? plural(Math.floor(mins / 60), 'hour')
    : plural(Math.floor(mins / (24 * 60)), 'day')
}

/**
 * The oldest blocking batch OTHER than `excludeId`, as a ready-made error
 * string, or null when nothing blocks. A fresh diff against a half-written
 * register would mis-count and drop new-record events, so a new upload (or the
 * first commit of a new batch) must wait. Blocks on a stopped batch AND on one
 * another admin is saving right now; never on a superseded one (it is out of
 * date and can only be discarded). `excludeId` is the batch being committed
 * itself; a retry never reaches this check at all.
 *
 * Fails CLOSED: if a read errors we cannot prove nothing is half-written.
 */
export async function unfinishedImportBlock(admin: Admin, excludeId?: string): Promise<string | null> {
  let q = (admin as any)
    .from('doc201_import_batches')
    .select('id, source_filename, file_date, created_at, commit_started_at')
    .eq('status', 'preview')
    .or(unfinishedFilter())
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(UNFINISHED_LIST_CAP)
  if (excludeId) q = q.neq('id', excludeId)
  const { data, error } = await q
  if (error) {
    console.error('[doc201 import] unfinished import check failed', { error })
    return UNFINISHED_CHECK_FAILED
  }
  const rows: any[] = Array.isArray(data) ? data : []
  if (rows.length === 0) return null

  let refs: Doc201CommittedRef[] = []
  if (typeof rows[0].created_at === 'string') {
    const committed = await readCommittedAfter(admin, rows[0].created_at)
    if (committed.failed) return UNFINISHED_CHECK_FAILED
    refs = committed.refs
  }
  const nowMs = Date.now()
  for (const r of rows) {
    const c = classifyUnfinished(
      {
        fileDate: typeof r.file_date === 'string' ? r.file_date : null,
        createdAt: String(r.created_at),
        commitStartedAt: typeof r.commit_started_at === 'string' ? r.commit_started_at : null,
      },
      refs,
      nowMs,
    )
    if (c.state === 'superseded') continue
    const name = typeof r.source_filename === 'string' && r.source_filename ? r.source_filename : 'the 201 list'
    return c.state === 'saving'
      ? unfinishedImportSavingMessage(name, c.savingSince)
      : unfinishedImportBlockMessage(name)
  }
  return null
}
