// lib/dar/closed-cell-holds.ts
//
// The office list of closed-pay holds (20270120110100, #2968): a DAR line at site B that would have overwritten a closed-payroll time record at site A is
// HELD, not applied, and waits here for the office. Read through the gated definer RPC `dar_closed_cell_holds` with the SESSION client (admin tier AND
// Manhour view; the table admits nobody). Model: lib/dar/claim-clashes.ts. Also the resolver's argument and error mapping, and the service-role lookup the
// DAR writers and report loaders use for their toast and badge.
import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { isMissingFunction, type HeldGuard } from '@/lib/dar/closed-hold-text'

export type ClosedHoldState = 'held' | 'no_time_record' | 'sorted'

/** A saved time chart (DMC document) of A or B that covers the day (VG-1). */
export type ClosedHoldChart = { id: string; detachmentId: string; periodCode: string; signed: boolean; hasSnapshot: boolean }

/** What Count at B would write for B's line (dar__apply_preview): null = it writes nothing. */
export type ClosedHoldCountResult = { status: string | null; hours: number | null; timeIn: string | null; timeOut: string | null }

/** The time record that exists NOW for the guard-day (live values, never the stored prior_*). */
export type ClosedHoldCell = {
  id: string
  detachmentId: string | null
  source: string | null
  status: string | null
  timeIn: string | null
  timeOut: string | null
  hoursWorked: number | null
  hoursRendered: number | null
}

export type OpenClosedHold = {
  id: string
  guardId: string
  guardName: string
  workDate: string
  /** The site A: owns the time record whose payroll is closed. */
  aId: string
  aName: string
  /** The site B: its report asked to count the guard. */
  bId: string
  bName: string
  state: ClosedHoldState
  holdCount: number
  heldByName: string | null
  cell: ClosedHoldCell | null
  /** B's line as it is now (the stored values when the line is no longer live). */
  bTimeIn: string | null
  bTimeOut: string | null
  bStatusCode: string | null
  bStatusLabel: string | null
  aClosed: boolean
  bClosed: boolean
  /** Why Count at B would be refused (the line needs its times); null = it can be counted. */
  bLineNeeds: string | null
  countResult: ClosedHoldCountResult | null
  charts: ClosedHoldChart[]
  /** Sent back with the decision: the database refuses if the cell, the line or the hold moved since. */
  token: string
  canEdit: boolean
}

export type ClosedCellHoldsResult = { holds: OpenClosedHold[]; failed: boolean }

const STATES: readonly string[] = ['held', 'no_time_record', 'sorted']
const num = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : Number(v))

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function mapClosedHold(r: any): OpenClosedHold {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cp = r.count_result as any
  return {
    id: String(r.id),
    guardId: String(r.guard_id),
    guardName: r.guard_name ?? 'A guard',
    workDate: String(r.work_date),
    aId: String(r.a_detachment_id),
    aName: r.a_detachment_name ?? '(removed site)',
    bId: String(r.b_detachment_id),
    bName: r.b_detachment_name ?? '(removed site)',
    state: (STATES.includes(r.state) ? r.state : 'sorted') as ClosedHoldState,
    holdCount: Number(r.hold_count ?? 1),
    heldByName: r.held_by_name ?? null,
    cell: r.cell_id ? {
      id: String(r.cell_id),
      detachmentId: r.cell_detachment_id ? String(r.cell_detachment_id) : null,
      source: r.cell_source ?? null,
      status: r.cell_status ?? null,
      timeIn: r.cell_time_in ?? null,
      timeOut: r.cell_time_out ?? null,
      hoursWorked: num(r.cell_hours_worked),
      hoursRendered: num(r.cell_hours_rendered),
    } : null,
    bTimeIn: r.b_time_in ?? null,
    bTimeOut: r.b_time_out ?? null,
    bStatusCode: r.b_status_code ?? null,
    bStatusLabel: r.b_status_label ?? null,
    aClosed: r.a_closed === true,
    bClosed: r.b_closed === true,
    bLineNeeds: r.b_line_needs ?? null,
    countResult: cp && typeof cp === 'object'
      ? { status: cp.status ?? null, hours: num(cp.hours), timeIn: cp.time_in ?? null, timeOut: cp.time_out ?? null }
      : null,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    charts: (Array.isArray(r.charts) ? r.charts : []).map((c: any): ClosedHoldChart => ({
      id: String(c.id), detachmentId: String(c.detachment_id), periodCode: String(c.period_code ?? ''), signed: c.signed === true, hasSnapshot: c.has_snapshot === true,
    })),
    token: String(r.token),
    canEdit: r.can_edit === true,
  }
}

export async function loadClosedCellHolds(): Promise<ClosedCellHoldsResult> {
  try {
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any).rpc('dar_closed_cell_holds')
    if (error) {
      // 42501 = an admin without Manhour view: no tab, no error banner.
      if (error.code === '42501' || isMissingFunction(error.code)) return { holds: [], failed: false }
      console.error('[dar/closed-cell-holds] list failed', { code: error.code, error })
      return { holds: [], failed: true }
    }
    return { holds: ((data ?? []) as unknown[]).map(mapClosedHold), failed: false }
  } catch (e) {
    console.error('[dar/closed-cell-holds] list threw', { error: e })
    return { holds: [], failed: true }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The resolver (dar_resolve_closed_cell_hold)

export type ClosedHoldAction = 'keep' | 'count' | 'close'
const RPC_ACTION: Record<ClosedHoldAction, string> = { keep: 'keep_at_holder', count: 'count_at_attempt', close: 'close' }

/**
 * The resolver's arguments. The database refuses a closed-site list on Keep / Close and requires one on Count, so the list is sent for Count only.
 * Returns null for input the database would call 22023 (the action then answers "reload" without calling it).
 */
export function resolveRpcArgs(i: { holdId: string; action: ClosedHoldAction; expectedToken: string; expectedClosedSiteIds: string[] | null }) {
  if (!(i.action in RPC_ACTION) || !i.expectedToken) return null
  if (i.action === 'count' ? !Array.isArray(i.expectedClosedSiteIds) : i.expectedClosedSiteIds !== null) return null
  return {
    p_hold_id: i.holdId,
    p_action: RPC_ACTION[i.action],
    p_expected_token: i.expectedToken,
    p_expected_closed_sites: i.action === 'count' ? i.expectedClosedSiteIds : null,
  }
}

export const NOT_ALLOWED = 'You do not have permission to change this.'
export const TRY_AGAIN = "Someone else was changing this guard's day. Try again."
export const CHANGED = 'This changed while you were looking. The list has been refreshed.'
export const GONE = 'That one is no longer on the list. The list has been refreshed.'
export const SORTED_ALREADY = 'Someone already sorted this one. The list has been refreshed.'
export const NEEDS_TIMES = "The report's line still needs its times. Open the report, add them, then count the guard here."
export const COULD_NOT_SAVE = 'Could not save that choice. Please try again.'

/** A database refusal as a sentence. `retried` = a deadlock (40P01) or busy lock (55P03) survived the one automatic retry. */
export function resolveErrorMessage(code: string | undefined): { error: string; refresh?: boolean } {
  switch (code) {
    case '42501': return { error: NOT_ALLOWED }
    case 'P0001': return { error: SORTED_ALREADY, refresh: true }
    case 'P0002': return { error: GONE, refresh: true }
    case 'EWT01': return { error: CHANGED, refresh: true }
    case 'EWT05': return { error: NEEDS_TIMES, refresh: true }
    case '40P01':
    case '55P03': return { error: TRY_AGAIN, refresh: true }
    default: return { error: COULD_NOT_SAVE }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// B's writers and report loaders (service role): the live holds whose filing is at this site on this day.

/** `dar_report_closed_holds`. Never throws and never blocks a save: a failed lookup shows nothing. `entryIds` narrows to the lines just written (P2-1). */
export async function loadReportClosedHolds(detachmentId: string, workDate: string, entryIds?: string[] | null): Promise<HeldGuard[]> {
  if (entryIds && entryIds.length === 0) return []
  try {
    if (!hasAdminClient()) return []
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (createAdminClient() as any).rpc('dar_report_closed_holds', {
      p_detachment: detachmentId, p_date: workDate, p_entry_ids: entryIds ?? null,
    })
    if (error) {
      if (isMissingFunction(error.code)) return []
      console.error('[dar/closed-cell-holds] report lookup failed', { code: error.code, error })
      return []
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return ((data ?? []) as any[]).map((r): HeldGuard => ({
      guardId: String(r.guard_id),
      guardName: r.guard_name ?? 'A guard',
      closedSiteName: r.a_detachment_name ?? 'another site',
      state: r.state === 'no_time_record' ? 'no_time_record' : 'held',
    }))
  } catch (e) {
    console.error('[dar/closed-cell-holds] report lookup threw', { error: e })
    return []
  }
}
