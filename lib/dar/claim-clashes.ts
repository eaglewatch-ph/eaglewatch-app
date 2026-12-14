// lib/dar/claim-clashes.ts
//
// The office list of guards two sites tried to claim for the same day (dar_claim_clashes, 20270116210000). Read through the gated
// definer RPC with the SESSION client (admin tier AND Manhour view; the table itself admits nobody). The payroll state of every site a
// move would touch (`move_sites`: closed / allowed) comes from the same RPC, so the page and the move read one rule.
import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

/** Which kind of row the list shows (see dar_open_claim_clashes). */
export type ClaimClashRowKind = 'open' | 'pending' | 'moved_cell_kept' | 'moved_unclaimed'

/** A site the move would change the pay of, and whether its payroll for the day is closed / already allowed by the office. */
export type ClaimMoveSite = {
  siteId: string
  siteName: string
  role: 'holder' | 'attempt' | 'cell'
  closed: boolean
  allowed: boolean
}

export type OpenClaimClash = {
  id: string
  rowKind: ClaimClashRowKind
  guardId: string
  guardName: string
  workDate: string
  /** The site A: counts the guard NOW (the live claim; falls back to the snapshot). On a moved row: the site the guard was moved from. */
  holderDetachmentId: string
  holderDetachmentName: string
  holderPostName: string | null
  holderShift: string | null
  /** The site B: the one whose report was refused (and the one the office chose, once the row is pending or moved). */
  attemptDetachmentId: string
  attemptDetachmentName: string
  attemptPostName: string | null
  attemptShift: string | null
  /** The status B's refused line carried (a status that is not a present one gets no hours when B files it). */
  attemptStatusCode: string | null
  attemptedByName: string | null
  attemptedVia: string
  attemptCount: number
  lastAttemptAt: string
  version: number
  /** The DAR line that counts the guard NOW: the holder the confirm dialog names. The resolver refuses if a different line holds it by then. */
  holderEntryId: string | null
  /** False once the clash sorted itself out (the holder released, or the attempt site now holds the guard). */
  stillClashing: boolean
  /** No live claim at all: nobody counts the guard for the day right now. */
  nobodyCounts: boolean
  /** The site the office's newest decision for this guard-day says counts the guard (null = no decision), and whether it still waits for B to file. */
  decidedSiteId: string | null
  decidedSiteName: string | null
  decidedPending: boolean
  /** Who pressed "Allow the move" (pending rows). */
  closedOkByName: string | null
  /** Open and pending rows: every site whose pay the move changes. */
  moveSites: ClaimMoveSite[]
  /** moved_cell_kept rows: the site the kept hand-corrected time record sits at (not B; can be a third site, not always A). */
  cellDetachmentId: string | null
  cellDetachmentName: string | null
  canEdit: boolean
}

export type OpenClaimClashesResult = { clashes: OpenClaimClash[]; failed: boolean }

const KINDS: readonly string[] = ['open', 'pending', 'moved_cell_kept', 'moved_unclaimed']

export async function loadOpenClaimClashes(): Promise<OpenClaimClashesResult> {
  try {
    const supabase = await createClient()
    // Paged: PostgREST returns at most 1,000 rows per request, so a long list of old open clashes would otherwise hide the newer ones (a
    // report's own clash then shows no banner and never reaches the resolver). The RPC itself orders by first_attempt_at, id: the same
    // order here, with `id` (the table's primary key, unique) as the tiebreak fetchAllRows appends, so no row repeats or skips between pages.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let rows: any[]
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      rows = await fetchAllRows<any>(() => (supabase as any).rpc('dar_open_claim_clashes').order('first_attempt_at', { ascending: true }))
    } catch (e) {
      const code = (e as { code?: string }).code
      // 42501 = an admin without Manhour view: no section, no error banner.
      if (code === '42501') return { clashes: [], failed: false }
      console.error('[dar/claim-clashes] list failed', { code, error: e })
      return { clashes: [], failed: true }
    }
    const clashes = rows.map((r): OpenClaimClash => {
      const rowKind = (KINDS.includes(r.row_kind) ? r.row_kind : 'open') as ClaimClashRowKind
      // A moved row's live claim is already B's: the "from" site is the snapshot's A, never the current holder.
      const moved = rowKind === 'moved_cell_kept' || rowKind === 'moved_unclaimed'
      const holderId = String((moved ? r.holder_detachment_id : (r.current_holder_detachment_id ?? r.holder_detachment_id)))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const moveSites = (Array.isArray(r.move_sites) ? r.move_sites : []).map((s: any) => ({
        siteId: String(s.site_id),
        siteName: s.site_name ?? 'a site',
        role: s.role === 'attempt' || s.role === 'cell' ? s.role : 'holder',
        closed: s.closed === true,
        allowed: s.allowed === true,
      })) as ClaimMoveSite[]
      return {
        id: String(r.id),
        rowKind,
        guardId: String(r.guard_id),
        guardName: r.guard_name ?? 'A guard',
        workDate: String(r.work_date),
        holderDetachmentId: holderId,
        holderDetachmentName: (moved ? r.holder_detachment_name : (r.current_holder_detachment_name ?? r.holder_detachment_name)) ?? 'another site',
        holderPostName: (moved ? r.holder_post_name : (r.current_holder_post_name ?? r.holder_post_name)) ?? null,
        holderShift: (moved ? r.holder_shift : (r.current_holder_shift ?? r.holder_shift)) ?? null,
        attemptDetachmentId: String(r.attempt_detachment_id),
        attemptDetachmentName: r.attempt_detachment_name ?? 'the other site',
        attemptPostName: r.attempt_post_name ?? null,
        attemptShift: r.attempt_shift ?? null,
        attemptStatusCode: r.attempt_status_code ?? null,
        attemptedByName: r.attempted_by_name ?? null,
        attemptedVia: String(r.attempted_via),
        attemptCount: Number(r.attempt_count ?? 1),
        lastAttemptAt: String(r.last_attempt_at),
        version: Number(r.version),
        holderEntryId: r.current_holder_entry_id ? String(r.current_holder_entry_id) : null,
        stillClashing: r.still_clashing === true,
        nobodyCounts: r.nobody_counts === true,
        decidedSiteId: r.decided_site_id ? String(r.decided_site_id) : null,
        decidedSiteName: r.decided_site_name ?? null,
        decidedPending: r.decided_pending === true,
        closedOkByName: r.closed_ok_by_name ?? null,
        moveSites,
        cellDetachmentId: r.cell_detachment_id ? String(r.cell_detachment_id) : null,
        cellDetachmentName: r.cell_detachment_name ?? null,
        canEdit: r.can_edit === true,
      }
    })
    return { clashes, failed: false }
  } catch (e) {
    console.error('[dar/claim-clashes] list threw', { error: e })
    return { clashes: [], failed: true }
  }
}

/** The rows of the office list that concern one site's report for one day: this site is the holder (A), the attempt site (B), or the kept-cell site of a moved_cell_kept row. */
export function claimClashesForReport(clashes: OpenClaimClash[], detachmentId: string, workDate: string): OpenClaimClash[] {
  return clashes.filter(c => c.workDate === workDate && (
    c.holderDetachmentId === detachmentId
    || c.attemptDetachmentId === detachmentId
    || (c.rowKind === 'moved_cell_kept' && c.cellDetachmentId === detachmentId)
  ))
}

/** One saved time record (dtr_entries) of a clash row's guard on its work date, at one site. */
export type ClashDayEntry = {
  id: string
  siteName: string | null
  timeIn: string | null
  timeOut: string | null
  status: string
  /** Hand-corrected (manually_edited_at set): the same test the database uses to keep a cell when it moves a guard. */
  handEdited: boolean
}

/** The dtr_entries columns the box reads; `detachments` is the embed of the entry's site. */
export type ClashDayEntryRow = {
  id: string
  guard_id: string
  work_date: string
  time_in: string | null
  time_out: string | null
  status: string | null
  manually_edited_at: string | null
  detachments: { name: string | null } | { name: string | null }[] | null
}

/** Rows read for the guards x dates cross product, kept only for the exact (guard, day) pair of each clash: clash id -> its entries. */
export function groupClashDayEntries(clashes: Pick<OpenClaimClash, 'id' | 'guardId' | 'workDate'>[], rows: ClashDayEntryRow[]): Record<string, ClashDayEntry[]> {
  const byPair = new Map<string, ClashDayEntry[]>()
  for (const r of rows) {
    const site = Array.isArray(r.detachments) ? r.detachments[0] : r.detachments
    const key = `${r.guard_id}|${r.work_date}`
    const list = byPair.get(key) ?? []
    list.push({ id: r.id, siteName: site?.name ?? null, timeIn: r.time_in, timeOut: r.time_out, status: r.status ?? '', handEdited: r.manually_edited_at !== null && r.manually_edited_at !== undefined })
    byPair.set(key, list)
  }
  const out: Record<string, ClashDayEntry[]> = {}
  for (const c of clashes) out[c.id] = byPair.get(`${c.guardId}|${c.workDate}`) ?? []
  return out
}

export type ClashDayEntriesResult = { entries: Record<string, ClashDayEntry[]>; failed: boolean }

/** The saved time records of every listed guard-day, at every site, in ONE batched read (session client: the page's admin gate, RLS reads all for the admin tier). */
export async function loadClashDayEntries(clashes: Pick<OpenClaimClash, 'id' | 'guardId' | 'workDate'>[]): Promise<ClashDayEntriesResult> {
  if (clashes.length === 0) return { entries: {}, failed: false }
  try {
    const supabase = await createClient()
    // Batch the distinct guard-day pairs, then derive BOTH .in lists from each batch, so neither list can outgrow the request URL.
    const pairs = [...new Set(clashes.map(c => `${c.guardId}|${c.workDate}`))]
    const fetched = await selectAllInChunks<ClashDayEntryRow>(pairs, batch => {
      const guardIds = [...new Set(batch.map(p => p.split('|')[0]))]
      const dates = [...new Set(batch.map(p => p.split('|')[1]))]
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (supabase as any)
        .from('dtr_entries')
        .select('id, guard_id, work_date, time_in, time_out, status, manually_edited_at, detachments!detachment_id(name)')
        .in('guard_id', guardIds)
        .in('work_date', dates)
    })
    // A batch's guards x dates can cover a pair that sits in another batch: keep each saved entry once.
    const rows = [...new Map(fetched.map(r => [r.id, r])).values()]
    const entries = groupClashDayEntries(clashes, rows)
    for (const list of Object.values(entries)) list.sort((a, b) => (a.timeIn ?? '').localeCompare(b.timeIn ?? '') || (a.siteName ?? '').localeCompare(b.siteName ?? ''))
    return { entries, failed: false }
  } catch (e) {
    console.error('[dar/claim-clashes] day entries failed', { error: e })
    return { entries: {}, failed: true }
  }
}
