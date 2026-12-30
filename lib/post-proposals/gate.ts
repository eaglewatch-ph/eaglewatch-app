// lib/post-proposals/gate.ts
import { authorizedGdsForDate } from '@/app/dashboard/admin/master-lists/stores/duty-utils'   // pure, client-safe
import type { IdofEntry } from '@/types/master-lists'
import { addDaysPHT, dayOfWeekPHT, formatDatePHT } from '@/lib/datetime/pht'
import { WEEKDAYS, type LivePost, type ProposalItem, type Weekday } from './types'
import { applyItemsToPosts, countCell } from './apply-preview'

export type CellVerdict = {
  shift: 'DS'|'NS'; dow: Weekday; sampleDate: string
  before: number; after: number; authorized: number; authorizedTotal: number
  temporaryAfter: number             // temporary posts on the cell after the changes (`before` / `after` are permanent)
  raised: boolean; overshoot: boolean; shortfall: boolean
}
export type GateResult = {
  cells: CellVerdict[]
  blocking: CellVerdict[]            // raised && overshoot
  shortfalls: CellVerdict[]          // informational
  hoursChanged: boolean              // any window differs from live (or a create carries a window)
  needsIdofLink: boolean             // hoursChanged && !idofLinked
  cosmeticOnly: boolean              // no cell changed, !hoursChanged, no deactivate
  hasDeactivation: boolean
  canApprove: boolean                // blocking.length === 0 && !needsIdofLink
}

/** `todayStr` is todayPHT(); the sample date for each weekday is its next occurrence
 *  (today inclusive) — the same anchoring IdofMismatchWidget uses. */
export function sampleDateForDow(todayStr: string, dow: Weekday): string {
  const todayIdx = dayOfWeekPHT(todayStr)                                  // 0=Sun
  const target = (WEEKDAYS.indexOf(dow) + 1) % 7                          // monday=1 … sunday=0
  const offset = (target - todayIdx + 7) % 7
  return addDaysPHT(todayStr, offset)
}

/** The IDOF to pre-select when hours change and none is linked: the entry in force on `today` (permanent before temporary,
 *  then the latest start), else the newest one filed. Null when the site has none. */
export function suggestIdofEntryId(idofs: IdofEntry[], today: string): string | null {
  const newest = (a: IdofEntry, b: IdofEntry) => (b.created_at ?? '').localeCompare(a.created_at ?? '')
  const inForce = idofs.filter(i => (!i.start_date || i.start_date <= today) && (!i.end_date || i.end_date >= today))
  const best = inForce.length
    ? inForce.sort((a, b) => Number(a.post_type !== 'permanent') - Number(b.post_type !== 'permanent')
        || (b.start_date ?? '').localeCompare(a.start_date ?? '') || newest(a, b))
    : [...idofs].sort(newest)
  return best[0]?.id ?? null
}

/** How an IDOF reads in the link selects. */
export function idofOptionLabel(e: IdofEntry): string {
  const range = `${formatDatePHT(e.start_date)} – ${e.end_date ? formatDatePHT(e.end_date) : 'ongoing'}`
  return e.idof_number ? `${e.idof_number} · ${range}` : range
}

export function evaluateGate(input: {
  live: LivePost[]; items: ProposalItem[]; idofs: IdofEntry[]; todayStr: string; idofLinked: boolean
}): GateResult {
  const after = applyItemsToPosts(input.live, input.items)
  const cells: CellVerdict[] = []
  for (const shift of ['DS','NS'] as const) for (const dow of WEEKDAYS) {
    const b = countCell(input.live, shift, dow), a = countCell(after, shift, dow)
    const sampleDate = sampleDateForDow(input.todayStr, dow)
    const s = shift === 'DS' ? 'day' : 'night'
    const authorized = authorizedGdsForDate(input.idofs, sampleDate, s, 'permanent')
    const authorizedTotal = authorized + authorizedGdsForDate(input.idofs, sampleDate, s, 'temporary')
    const raised = a.permanent > b.permanent
    cells.push({ shift, dow, sampleDate, before: b.permanent, after: a.permanent, temporaryAfter: a.temporary, authorized, authorizedTotal,
      raised, overshoot: a.permanent > authorized, shortfall: a.permanent + a.temporary < authorizedTotal })
  }
  const liveById = new Map(input.live.map(p => [p.id, p]))
  // Duty-hour provenance rule (§0.1): a change to a post's DS/NS window needs an IDOF linked.
  // This MUST stay identical to the `EXISTS (...)` clause in apply_post_proposal
  // (supabase/migrations/20260915100100_post_proposal_rpcs.sql) or the review panel tells the
  // admin something the database then contradicts. The plan's original pair disagreed on exactly
  // one input: an update that CLEARS a window (ds_start -> null) with no other item carrying a
  // start time. The SQL guarded the whole check behind a coarse "some item has a non-null
  // ds_start/ns_start", which a clear cannot satisfy, so the RPC applied it without an IDOF while
  // this function demanded one. Clearing a window is a duty-hour change, so both sides now use
  // the precise per-op rule below and the SQL's v_windows pre-filter is gone.
  // A reactivate follows the update rule: compared with the window the deactivated post still stores.
  const hoursChanged = input.items.some(i => {
    if (i.op === 'deactivate') return false
    // A create is hours-affecting only if it actually carries a window — otherwise Eton's 134
    // window-less seeded posts would each demand an IDOF link.
    if (i.op === 'create') return !!(i.ds_start || i.ds_end || i.ns_start || i.ns_end)
    const l = liveById.get(i.post_id!); if (!l) return false
    return i.ds_start !== l.ds_start || i.ds_end !== l.ds_end || i.ns_start !== l.ns_start || i.ns_end !== l.ns_end
  })
  const hasDeactivation = input.items.some(i => i.op === 'deactivate')
  const blocking = cells.filter(c => c.raised && c.overshoot)
  const cellsChanged = cells.some(c => c.after !== c.before)
  const needsIdofLink = hoursChanged && !input.idofLinked
  return {
    cells, blocking, shortfalls: cells.filter(c => c.shortfall), hoursChanged, needsIdofLink,
    cosmeticOnly: !cellsChanged && !hoursChanged && !hasDeactivation, hasDeactivation,
    canApprove: blocking.length === 0 && !needsIdofLink,
  }
}

export function describeCell(c: CellVerdict): string {
  return `${c.dow.slice(0,3).replace(/^./, ch => ch.toUpperCase())} ${c.shift}: ${c.after} permanent posts vs ${c.authorized} authorized`
}
