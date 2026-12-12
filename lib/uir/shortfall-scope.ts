// lib/uir/shortfall-scope.ts
// Shared scope helpers for the missed-UIR-days surfaces (the queue's "Guards with no UIR" card and calendar, the guard history calendar,
// the Compliance board): which clients of a UIR section have the "UIRs required" switch ON, and since when.
import { NAMED_UIR_CLIENT_NAMES, type UirSectionDef } from '@/lib/uir/sections'
import { resolveClientUirScopeChecked, uirClientRpcParams } from '@/lib/uir/scope'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { loadViewerCoverageWindows } from '@/lib/coverage-windows'
import type { CoverageWindow } from '@/lib/coverage-windows-core'
import type { SaAccess } from '@/lib/auth'
import { addMonthsPHT } from '@/lib/datetime/pht'
import type { NoUirDayRow } from '@/lib/uir/queue-filters'

/** One client of the section with the switch ON. `since` null = counted from the start. */
export type RequiredUirClient = { id: string; name: string; since: string | null }

/**
 * The clients of a section that require UIRs, read UNSCOPED (the section's own clients, not the viewer's sites): "UIRs aren't required for X" is a fact
 * about the section, so an SA with no sites there must not decide it. A failed read answers "required" (logged with a constant message): hiding
 * the calendar and the card for a read error would be worse than showing them.
 */
export async function loadSectionUirRequirement(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  section: Pick<UirSectionDef, 'clientName'>,
): Promise<{ ok: boolean; required: RequiredUirClient[] }> {
  try {
    const base = supabase.from('clients').select('id, name, uirs_required, uirs_required_since')
    const { data, error } = section.clientName === null
      ? await base.eq('uirs_required', true)
      : await base.eq('name', section.clientName)
    if (error) throw error
    const rows = ((data ?? []) as Array<{ id: string; name: string; uirs_required: boolean | null; uirs_required_since: string | null }>)
      .filter((r) => r.uirs_required === true && (section.clientName !== null || !NAMED_UIR_CLIENT_NAMES.includes(r.name)))
    return { ok: true, required: rows.map((r) => ({ id: r.id, name: r.name, since: r.uirs_required_since ?? null })) }
  } catch (error) {
    console.error('[uir-requirement] clients read failed', { error })
    return { ok: false, required: [{ id: '', name: '', since: null }] }
  }
}

/**
 * The viewer's FULL site scope for the shortfall RPCs, all clients: a non-admin's own stores / detachments (a head SA's already own ∪ head, lib/auth.ts);
 * an admin's every store and detachment (no site filter, like the Compliance board). The RPCs admit rows by this scope alone and the section's client is
 * a separate filter on the row's resolved client, so a row at another client's detachment still counts toward the section its store belongs to.
 * A failed admin read is `{ ok: false }` (never "no restriction").
 */
export async function loadViewerFullScope(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  access: Pick<SaAccess, 'isAdmin' | 'storeIds' | 'detachmentIds'>,
): Promise<{ ok: true; storeIds: string[]; detachmentIds: string[] } | { ok: false }> {
  if (!access.isAdmin) return { ok: true, storeIds: access.storeIds, detachmentIds: access.detachmentIds }
  try {
    const [stores, dets] = await Promise.all([
      fetchAllRows<{ id: string }>(() => supabase.from('stores').select('id')),
      fetchAllRows<{ id: string }>(() => supabase.from('detachments').select('id')),
    ])
    return { ok: true, storeIds: stores.map((r) => r.id), detachmentIds: dets.map((r) => r.id) }
  } catch (error) {
    console.error('[uir-shortfall-scope] all-sites read failed', { error })
    return { ok: false }
  }
}

export type ShortfallScope =
  | {
      ok: true; ownStoreIds: string[]; ownDetIds: string[]; covWindows: CoverageWindow[]; coveredIds: string[]
      /** p_client_id / p_exclude_client_ids of the section: spread into every shortfall RPC call. */
      clientParams: ReturnType<typeof uirClientRpcParams>
    }
  | { ok: false }

/**
 * The scope a section's missed-days reads use: the viewer's FULL own stores / detachments (all clients, see loadViewerFullScope) plus every detachment
 * the viewer covers through a coverage window that is not already own (no client filter: the RPC's client params select the section's rows), and the
 * section's client params. A failed lookup is `{ ok: false }` (never "no restriction"); a failed coverage read degrades to the own scope (logged by the loader).
 */
export async function resolveShortfallScope(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  access: SaAccess,
  section: Pick<UirSectionDef, 'clientName'>,
): Promise<ShortfallScope> {
  const res = await resolveClientUirScopeChecked(supabase, access, section.clientName)
  if (!res.ok) return { ok: false }
  const full = await loadViewerFullScope(supabase, access)
  if (!full.ok) return { ok: false }
  let covWindows: CoverageWindow[] = []
  let coveredIds: string[] = []
  if (!access.isAdmin) {
    const cov = await loadViewerCoverageWindows(supabase, access.userId)
    if (cov.ok) {
      const own = new Set(full.detachmentIds)
      const extra = Array.from(new Set(cov.windows.map((w) => w.detachmentId))).filter((id) => !own.has(id))
      if (extra.length) { covWindows = cov.windows; coveredIds = extra }
    }
  }
  return {
    ok: true, ownStoreIds: full.storeIds, ownDetIds: full.detachmentIds, covWindows, coveredIds,
    clientParams: uirClientRpcParams(res.scope),
  }
}

/**
 * The `?month=` of the guard calendar: a real YYYY-MM from 2000 up to the month of `lastCountable` (a YYYY-MM-DD), else null (the caller falls
 * back to its default month). Unbounded, `9999-12` rendered a future month whose day iterator never terminates (the year-10000 key sorts below
 * its own end), hanging the server render; a month after the last counted one has nothing to show anyway.
 */
export function parseHistoryMonth(raw: string | undefined, lastCountable: string): string | null {
  if (!raw || !/^\d{4}-(0[1-9]|1[0-2])$/.test(raw)) return null
  return raw >= '2000-01' && raw <= lastCountable.slice(0, 7) ? raw : null
}

/** The month before / after a YYYY-MM. */
export const shiftHistoryMonth = (month: string, n: number): string => addMonthsPHT(`${month}-01`, n).slice(0, 7)

/**
 * The guard calendar's cells and summary for one month. `own` is the own by-day read, `covered` the covered reads (merged by the caller).
 * Cells: every duty day, the own state winning over a covered one (a covered-only day is flagged `coveredOnly`: it still opens the day page, view-only). Summary: own-read misses count;
 * covered misses count only when the guard has NO own miss anywhere in the displayed month (the ownership window = the month capped at lastCountable),
 * the same decision QueueSection makes for a list whose period is that month.
 */
export function guardMonthCells(own: readonly NoUirDayRow[], covered: readonly NoUirDayRow[]) {
  const cells = new Map<string, NoUirDayRow & { coveredOnly?: boolean }>()
  for (const r of covered) cells.set(r.report_date, { ...r, coveredOnly: true })
  for (const r of own) cells.set(r.report_date, r)
  const short = (r: NoUirDayRow) => r.zero_guards + r.one_guards > 0
  const ownMissed = own.some(short)
  const counted = ownMissed ? own.filter(short) : covered.filter(short)
  return {
    cells,
    shortDays: counted.length,
    none: counted.filter((r) => r.zero_guards > 0).length,
    one: counted.filter((r) => r.zero_guards === 0 && r.one_guards > 0).length,
  }
}
