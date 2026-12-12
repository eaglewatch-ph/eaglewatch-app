// lib/sa-payroll/corrections/history.ts  (SERVER-ONLY: service-role name lookups; the Corrections page and the sound-off page read it)
//
// The correction list behind the Corrections page and the sound-off detail page's history block.
//
// Completeness rules (a failed or short read must never look like "no corrections"):
//  - The list itself is paged with fetchAllRows (unique order: requested_at, then the default unique `id` tie-break), so no row
//    is skipped or repeated across PostgREST's 1,000-row pages and no history is cut at the cap.
//  - Target rows, created rows, later-correction lookups, profile names and employee rows are read with selectAllInChunks
//    (50 ids per request) over DISTINCT ids only: a plain .in() over 100+ ids is silently truncated by the URL limit.
//  - A failed list / target / later-correction read is `{ ok: false }`. A failed NAME chunk only nulls the names of that chunk
//    (the rows still render). Who filed a request is the ONE predicate in ./pending; an SA whose employee row could not be read,
//    or a failed requester lookup, is flagged ownLoginUnknown:
//    Retry / Cancel stay hidden (fail closed) rather than being offered on a request that may be the SA's own.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { chunkIds, selectAllInChunks } from '@/lib/supabase/chunked-in'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { CHECK_FAILED, previewStoredRow } from './apply-stored'
import { toClientPreview, type ClientPreview } from './client-preview'
import { withFixWindow, type FixWindow } from './fix-window'
import { requestedByOwnLoginFlags } from './pending'
import { snapshotMatches } from './snapshot'
import type { CorrectionKind } from './types'

export type CorrectionStatus = 'requested' | 'applied' | 'rejected' | 'cancelled' | 'reverted'

export type CorrectionListItem = {
  id: string
  saId: string
  saName: string | null
  soundoffId: string
  kind: CorrectionKind
  status: CorrectionStatus
  reason: string
  requestedAt: string
  /** The time the SA (or admin) proposed, ISO; null for kinds that take none. */
  proposedAt: string | null
  decidedAt: string | null
  /** The reviewer's note on an approved / rejected request (null when none, and always null on an admin-direct fix). */
  decisionNote: string | null
  /** The instant a reviewer applied INSTEAD of proposedAt ("approve with a different time"); null = applied as asked. Show it with formatReviewerChange. */
  reviewerProposedAt: string | null
  decidedByName: string | null
  revertedAt: string | null
  revertedByName: string | null
  revertReason: string | null
  /** correct_time: the target's instant before / after (from the stored images); add_end / add_start: toAt is the added row's instant. */
  fromAt: string | null
  toAt: string | null
  /** The TARGET sound-off has deleted_at set (a Trash correction not yet reverted). */
  targetInTrash: boolean
  /** The row an add_end / add_start CREATED has deleted_at set (a reverted add). Independent of targetInTrash. */
  createdInTrash: boolean
  /** Mirrors the revert RPC's later_correction refusal exactly: no applied correction decided later has its TARGET among the rows
   *  this one's before / after images name (an add_* names only the row it created, so a later fix of its target does not count). */
  isLatestForRows: boolean
  /** The id of the correction that makes this one's Revert refuse with later_correction: among the applied corrections counted by
   *  isLatestForRows, the most recent (one with an unknown decided_at counts as the most recent). null exactly when isLatestForRows.
   *  Only APPLIED rows ever block: a reverted, rejected, cancelled or waiting correction never does. */
  blockedByCorrectionId: string | null
  /** A 4b request filed by the SA themself: true only when the SA's employee row was read AND the requester is one of its logins. */
  requestedByOwnLogin: boolean
  /** The SA's employee row could not be read, so who filed the request is unknown: Retry / Cancel stay hidden (fail closed). */
  ownLoginUnknown: boolean
  /** The target sound-off as it stands now (for resuming a waiting request in the Fix dialog); null when unreadable. */
  targetAt: string | null
  targetType: 'start' | 'end' | 'day_off' | null
  /** The image of the target the request was filed against (what the SA saw); compared with the live one before Approve. */
  targetSnapshot: unknown
}

export type CorrectionsResult = { ok: true; items: CorrectionListItem[] } | { ok: false }

const TABLE = 'sa_soundoff_corrections'
const COLS =
  'id, sa_id, soundoff_id, kind, proposed_at, reviewer_proposed_at, reason, status, requested_by, requested_at, decided_by, decided_at, decision_note, reverted_by, reverted_at, revert_reason, before, after, target_snapshot, created_soundoff_id'
const LIST_STATUSES: CorrectionStatus[] = ['requested', 'applied', 'rejected', 'cancelled', 'reverted']
const DETAIL_STATUSES = ['applied', 'reverted']

type Row = {
  id: string; sa_id: string; soundoff_id: string; kind: CorrectionKind; proposed_at: string | null; reviewer_proposed_at: string | null; reason: string
  status: CorrectionStatus; requested_by: string; requested_at: string
  decided_by: string | null; decided_at: string | null; decision_note: string | null; reverted_by: string | null; reverted_at: string | null; revert_reason: string | null
  before: unknown; after: unknown; target_snapshot: unknown; created_soundoff_id: string | null
}
type TargetRow = { id: string; type: 'start' | 'end' | 'day_off'; submitted_at: string; deleted_at: string | null }
type LaterRow = { id: string; soundoff_id: string; decided_at: string | null }
type EmployeeRow = { id: string; full_name: string | null }
type ProfileRow = { id: string; full_name: string | null }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Client = SupabaseClient<any, any, any> | any

const iso = (v: unknown): string | null => {
  if (typeof v !== 'string' || !v) return null
  const t = Date.parse(v)
  return Number.isFinite(t) ? new Date(t).toISOString() : null
}
const imageAt = (images: unknown, i = 0): string | null => {
  const e = Array.isArray(images) ? (images[i] as { submitted_at?: unknown } | undefined) : undefined
  return iso(e?.submitted_at)
}
const imageIds = (images: unknown): string[] =>
  Array.isArray(images) ? images.map((e) => (e as { id?: unknown })?.id).filter((x): x is string => typeof x === 'string') : []
const uniq = <T,>(xs: T[]): T[] => [...new Set(xs)]
const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** The row ids the revert RPC calls v_ids: the rows named by the stored before / after images. */
const imageRowIds = (c: { before: unknown; after: unknown }): string[] => uniq([...imageIds(c.before), ...imageIds(c.after)])

/** Page one filtered read of the corrections table. Throws on a failed page (callers turn that into `{ ok: false }`). */
async function readRows(client: Client, statuses: string[], filter: (q: any) => any): Promise<Row[]> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return fetchAllRows<Row>(
    () => filter(client.from(TABLE).select(COLS).in('status', statuses)).order('requested_at', { ascending: false }),
  )
}

/** Names for a set of ids, chunk by chunk: a failed chunk marks only ITS ids as failed (the rest still resolve). */
async function readByIds<T extends { id: string }>(
  client: Client, table: string, cols: string, ids: string[],
): Promise<{ rows: Map<string, T>; failed: Set<string> }> {
  const rows = new Map<string, T>()
  const failed = new Set<string>()
  await Promise.all(chunkIds(uniq(ids)).map(async (chunk) => {
    try {
      const got = await selectAllInChunks<T>(chunk, (c) => client.from(table).select(cols).in('id', c))
      for (const r of got) rows.set(r.id, r)
    } catch (error) {
      console.error('[sa-payroll/corrections] history name read failed', { table, error })
      for (const id of chunk) failed.add(id)
    }
  }))
  return { rows, failed }
}

async function buildItems(client: Client, nameClient: Client | null, rows: Row[]): Promise<CorrectionsResult> {
  if (rows.length === 0) return { ok: true, items: [] }

  // target + created rows (strict: a failed chunk fails the whole read)
  const rowIds = uniq(rows.flatMap((r) => [r.soundoff_id, ...(r.created_soundoff_id ? [r.created_soundoff_id] : [])]))
  let targets: TargetRow[]
  // applied corrections whose TARGET is one of the rows the listed corrections named in their images (strict as well): the
  // "is anything later?" lookup. Same rule as the revert RPC: c2.soundoff_id = ANY (v_ids).
  let laterRows: LaterRow[]
  try {
    const named = uniq(rows.flatMap(imageRowIds))
    ;[targets, laterRows] = await Promise.all([
      selectAllInChunks<TargetRow>(rowIds, (c) => client.from('sa_soundoffs').select('id, type, submitted_at, deleted_at').in('id', c)),
      selectAllInChunks<LaterRow>(named, (c) => client.from(TABLE).select('id, soundoff_id, decided_at').eq('status', 'applied').in('soundoff_id', c)),
    ])
  } catch (error) {
    console.error('[sa-payroll/corrections] history read failed', { error })
    return { ok: false }
  }
  const targetById = new Map(targets.map((t) => [t.id, t]))
  // row id -> the applied corrections that target it (one index, so the per-item check is a lookup, not a rescan)
  const appliedByTarget = new Map<string, LaterRow[]>()
  for (const l of laterRows) {
    const list = appliedByTarget.get(l.soundoff_id)
    if (list) list.push(l)
    else appliedByTarget.set(l.soundoff_id, [l])
  }

  // names (best effort): admins from profiles, SAs from employees
  const profileIds = uniq(rows.flatMap((r) => [r.decided_by, r.reverted_by]).filter((x): x is string => !!x))
  const saIds = uniq(rows.map((r) => r.sa_id))
  const profiles = nameClient ? await readByIds<ProfileRow>(nameClient, 'profiles', 'id, full_name', profileIds) : null
  const employees = nameClient ? await readByIds<EmployeeRow>(nameClient, 'employees', 'id, full_name', saIds) : null
  const filedFlags = nameClient
    ? await requestedByOwnLoginFlags(nameClient, rows.map((r) => ({ id: r.id, requestedBy: r.requested_by, saId: r.sa_id })))
    : ({ ok: false } as const)
  const profileName = (id: string | null): string | null => {
    if (!id || !profiles) return null
    const n = profiles.rows.get(id)?.full_name
    return typeof n === 'string' && n.trim() ? n : null
  }

  const items = rows.map((r): CorrectionListItem => {
    const myDecided = r.decided_at ? Date.parse(r.decided_at) : null
    // Every applied correction the revert RPC would call "later" (same test, fail closed: an unknown decided_at on either side counts).
    const blockers = new Map<string, number>() // id -> decided instant (Infinity = unknown)
    for (const rowId of imageRowIds(r)) {
      for (const o of appliedByTarget.get(rowId) ?? []) {
        if (o.id === r.id) continue
        const oDecided = o.decided_at ? Date.parse(o.decided_at) : null
        if (myDecided === null || oDecided === null || oDecided >= myDecided) blockers.set(o.id, oDecided ?? Number.POSITIVE_INFINITY)
      }
    }
    const isLatestForRows = blockers.size === 0
    // name the most recent blocker (ties by id): the one that has to be reverted first
    let blockedByCorrectionId: string | null = null
    let blockedAt = Number.NEGATIVE_INFINITY
    for (const [id, at] of blockers) {
      if (blockedByCorrectionId === null || at > blockedAt || (at === blockedAt && id > blockedByCorrectionId)) { blockedByCorrectionId = id; blockedAt = at }
    }

    // Who filed it is the ONE predicate in ./pending (requestedByOwnLoginFlags); a failed batch lookup, no service-role client, or an
    // SA row that could not be read all fail closed to "unknown".
    const emp = employees?.rows.get(r.sa_id)
    const ownLoginUnknown = !emp || !filedFlags.ok
    const requestedByOwnLogin = !ownLoginUnknown && filedFlags.ok && filedFlags.byId[r.id] === true

    const target = targetById.get(r.soundoff_id)
    const created = r.created_soundoff_id ? targetById.get(r.created_soundoff_id) : undefined
    const snapshotAt = iso((r.target_snapshot as { submitted_at?: unknown } | null)?.submitted_at)

    let fromAt: string | null = null
    let toAt: string | null = null
    if (r.kind === 'correct_time') {
      fromAt = imageAt(r.before) ?? snapshotAt
      toAt = imageAt(r.after) ?? iso(r.proposed_at)
    } else if (r.kind === 'add_end' || r.kind === 'add_start') {
      toAt = imageAt(r.after) ?? iso(r.proposed_at)
    }

    return {
      id: r.id, saId: r.sa_id, saName: emp && typeof emp.full_name === 'string' && emp.full_name.trim() ? emp.full_name : null,
      soundoffId: r.soundoff_id, kind: r.kind, status: r.status, reason: r.reason,
      requestedAt: iso(r.requested_at) ?? r.requested_at, proposedAt: iso(r.proposed_at), reviewerProposedAt: iso(r.reviewer_proposed_at), decidedAt: iso(r.decided_at),
      decisionNote: typeof r.decision_note === 'string' && r.decision_note.trim() ? r.decision_note : null,
      decidedByName: profileName(r.decided_by), revertedAt: iso(r.reverted_at), revertedByName: profileName(r.reverted_by), revertReason: r.revert_reason,
      fromAt, toAt,
      targetInTrash: !!target?.deleted_at, createdInTrash: !!created?.deleted_at,
      isLatestForRows, blockedByCorrectionId, requestedByOwnLogin, ownLoginUnknown,
      targetAt: target ? iso(target.submitted_at) : null, targetType: target?.type ?? null, targetSnapshot: r.target_snapshot,
    }
  })

  items.sort((a, b) => cmpStr(b.requestedAt, a.requestedAt) || cmpStr(a.id, b.id))
  return { ok: true, items }
}

/** Merge reads of the same table, de-duplicated by id. */
function dedupe(rows: Row[]): Row[] {
  const seen = new Map<string, Row>()
  for (const r of rows) seen.set(r.id, r)
  return [...seen.values()]
}

/**
 * The Corrections page list: waiting + applied + rejected + withdrawn + reverted, newest first. `admin` is the service-role client (read AFTER the page
 * gate), so a correction whose target is in Trash is still listed. A filter by soundoff also finds corrections that CREATED that
 * row (an added End), merged and de-duplicated. `window` (optional, fix-window.ts) keeps only the corrections whose target snapshot instant lies in it
 * (plus any whose instant is unreadable, so a strict caller still meets them); omitted = every correction, as before.
 */
export async function loadCorrectionsList(admin: Client, f: { saId?: string; soundoffId?: string; window?: FixWindow } = {}): Promise<CorrectionsResult> {
  try {
    const withSa = (q: any) => { const s = f.saId ? q.eq('sa_id', f.saId) : q; return f.window ? withFixWindow(s, f.window) : s } // eslint-disable-line @typescript-eslint/no-explicit-any
    const rows = f.soundoffId
      ? dedupe((await Promise.all([
          readRows(admin, LIST_STATUSES, (q) => withSa(q).eq('soundoff_id', f.soundoffId)),
          readRows(admin, LIST_STATUSES, (q) => withSa(q).eq('created_soundoff_id', f.soundoffId)),
        ])).flat())
      : await readRows(admin, LIST_STATUSES, withSa)
    return await buildItems(admin, admin, rows) // awaited: a rejection from buildItems must land in the catch below
  } catch (error) {
    console.error('[sa-payroll/corrections] history list read failed', { error })
    return { ok: false }
  }
}

/**
 * The sound-off detail page's history: applied + reverted corrections of this sound-off (as target or as the row an add created).
 * `client` is the session client for an SA (RLS: their own record via linked logins) or the admin client for an admin. Names come
 * from the service role when it is configured, else they are null.
 */
export async function loadCorrectionHistoryFor(client: Client, soundoffId: string): Promise<CorrectionsResult> {
  try {
    const rows = dedupe((await Promise.all([
      readRows(client, DETAIL_STATUSES, (q) => q.eq('soundoff_id', soundoffId)),
      readRows(client, DETAIL_STATUSES, (q) => q.eq('created_soundoff_id', soundoffId)),
    ])).flat())
    return await buildItems(client, hasAdminClient() ? createAdminClient() : null, rows) // awaited, as above
  } catch (error) {
    console.error('[sa-payroll/corrections] history read failed', { soundoffId, error })
    return { ok: false }
  }
}

// ---- effect previews for the Requested cards ------------------------------------------------------------------------------

/** What a Requested card shows for its effect. `pending` = not computed yet (open the card to preview); `out_of_date` = the sound-off
 *  changed since the SA asked (stored snapshot differs from the live one). Plain data: it crosses the RSC boundary. */
export type RequestPreview =
  | { ok: true; preview: ClientPreview }
  | { ok: false; code: string; message: string }
  | { ok: 'pending' }
  | { ok: 'out_of_date' }

/** One Requested card as the client component receives it. */
export type RequestCard = { item: CorrectionListItem; preview: RequestPreview; controls: boolean }

/** Strict previews run per page render: capped, and at most this many at once (each reads the SA's sound-offs and periods). */
export const PREVIEW_LIMIT = 20
export const PREVIEW_CONCURRENCY = 3

/**
 * Previews the first PREVIEW_LIMIT waiting SA-filed requests (the list is newest first) with 4a's previewCorrection, three at a time; the
 * rest are `pending` (the card has a "Preview effect" button). A per-item failure is that card's `{ ok: false }`, never the page's.
 * The stored target_snapshot is compared with the FRESH CorrectionPreview.targetSnapshot (ClientPreview has none) before mapping: a
 * difference is `out_of_date` and the card offers Reject only. Keyed by correction id; admin-started (stranded) rows get no entry.
 */
export async function loadRequestPreviews(admin: Client, items: CorrectionListItem[], nowMs: number): Promise<Record<string, RequestPreview>> {
  const mine = items.filter((i) => i.status === 'requested' && i.requestedByOwnLogin)
  const out: Record<string, RequestPreview> = {}
  for (const i of mine.slice(PREVIEW_LIMIT)) out[i.id] = { ok: 'pending' }
  const todo = mine.slice(0, PREVIEW_LIMIT)

  const one = async (i: CorrectionListItem): Promise<RequestPreview> => {
    try {
      // the SAME preview the Approve action re-runs (previewStoredRow), so the card and the action cannot drift
      const r = await previewStoredRow(admin, { sa_id: i.saId, soundoff_id: i.soundoffId, kind: i.kind, proposed_at: i.proposedAt, reason: i.reason }, nowMs)
      if ('error' in r) return { ok: false, code: r.code, message: r.error }
      const p = r.preview
      if (!snapshotMatches(i.targetSnapshot, p.targetSnapshot)) return { ok: 'out_of_date' }
      return { ok: true, preview: toClientPreview(p, { saId: i.saId, saName: i.saName ?? 'This SA', kind: i.kind, proposedAt: i.proposedAt }) }
    } catch (error) {
      console.error('[sa-payroll/corrections] request preview failed', { correctionId: i.id, error })
      return { ok: false, code: 'unavailable', message: CHECK_FAILED }
    }
  }

  let next = 0
  const worker = async () => {
    while (next < todo.length) {
      const i = todo[next++]
      out[i.id] = await one(i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(PREVIEW_CONCURRENCY, todo.length) }, worker))
  return out
}
