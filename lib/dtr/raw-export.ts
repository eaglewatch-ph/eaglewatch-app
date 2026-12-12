// lib/dtr/raw-export.ts
//
// "Export raw entries (CSV)" on the SA DTR pivot pages: ONE ROW PER dtr_entries
// ROW, scoped exactly like the page it was launched from.
//
//   * scope        — lib/dtr/dmc-scope.ts (shared with the page; server-side)
//   * status / q   — the page applies these in the browser (DtrPivotTable keeps a
//                    guard row if its search matches the branch name, the branch's
//                    group label or the guard name AND,
//                    with a status chip, any day in the period matches the chip).
//                    `filterDtrRawEntries` is the same rule over raw rows, using
//                    the same chip predicate (lib/dtr/status-filter.ts).
//   * hours        — dtrEntryHours (status is the authority), so the file's hours
//                    sum to the pivot's totals.
//
// Everything below the loader is pure so it is unit-tested without a database.
import { toCsv, type CsvColumn } from '@/lib/csv'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { dtrEntryHours } from '@/lib/dtr/hours'
import { dtrCellMatchesStatusFilter, dtrRowMatchesSearch } from '@/lib/dtr/status-filter'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { loadSiteAndHomeStoreEntries } from '@/lib/dmc/home-store-dayoffs'
import type { DarEntriesByDet } from '@/lib/dmc/decorate-dar-blocks'

export type DtrRawEntry = {
  id: string
  guard_id: string
  detachment_id: string
  /** Read for the placement of a no-post Day-Off (its home store); the CSV never prints it. */
  store_id?: string | null
  /** Set on a no-post Day-Off placed under its home store's site (loadDtrRawEntries): read-only in the grid, so no chip but "Day-off" keeps it. */
  homeStoreReadOnly?: true
  work_date: string
  time_in: string | null
  time_out: string | null
  hours_worked: number | string | null
  hours_rendered: number | string | null
  is_extension: boolean
  status: string
  shift: string | null
  confirmed_at: string | null
  confirmed_by: string | null
  manually_edited_at: string | null
  edit_reason_code: string | null
  edit_reason_detail: string | null
  flag_type: string | null
  source: string | null
  updated_at: string | null
  employees: { full_name: string | null; guard_code: string | null } | null
}

/** Per-detachment display strings: branch name, and its group label (null = ungrouped). */
export type DtrRawLabels = {
  detachmentNameById: ReadonlyMap<string, string>
  groupLabelById: ReadonlyMap<string, string | null>
}

export type DtrRawFilters = {
  status?: string | null
  q?: string | null
  /**
   * `${detachmentId}|${guardId}|${workDate}` of every OPEN DAR conflict (openDarConflictKeys). Needed
   * for the 'flagged' chip, which counts them on screen; absent = no conflict is known.
   */
  darOpenConflicts?: ReadonlySet<string>
}

/**
 * The pivot page's status chip + search, over raw rows. Rows are grouped the way
 * the grid groups them (one row per guard per detachment); a group is kept when:
 *   - q is empty, or the detachment name, its group label ("Group 22 · Iloilo") or
 *     the guard name contains it (case-insensitive substring; a group number matches
 *     exactly, so "group 3" skips Group 30 — the same `dtrRowMatchesSearch` the grid uses), AND
 *   - no chip is active, or any of the guard's entries in the window matches it.
 * A kept guard contributes ALL of their entries, like the grid row does.
 */
export function filterDtrRawEntries(
  entries: readonly DtrRawEntry[],
  labels: DtrRawLabels,
  filters: DtrRawFilters,
): DtrRawEntry[] {
  const q = (filters.q ?? '').toLowerCase()
  const status = filters.status ?? ''
  if (!q && !status) return [...entries]

  const groups = new Map<string, DtrRawEntry[]>()
  for (const e of entries) {
    const key = `${e.detachment_id}|${e.guard_id}`
    const g = groups.get(key)
    if (g) g.push(e)
    else groups.set(key, [e])
  }
  const out: DtrRawEntry[] = []
  for (const group of groups.values()) {
    const first = group[0]
    if (!dtrRowMatchesSearch(q, {
      detachmentName: labels.detachmentNameById.get(first.detachment_id) ?? '',
      groupLabel: labels.groupLabelById.get(first.detachment_id) ?? null,
      guardName: first.employees?.full_name ?? '',
    })) continue
    if (status && !group.some((e) => dtrCellMatchesStatusFilter(
      {
        confirmed: !!e.confirmed_at,
        isExtension: e.is_extension,
        flagType: e.flag_type,
        edited: !!e.manually_edited_at,
        status: e.status,
        readOnly: !!e.homeStoreReadOnly,
        darConflict: filters.darOpenConflicts?.has(`${e.detachment_id}|${e.guard_id}|${e.work_date}`) ? { open: true } : null,
      },
      status,
    ))) continue
    out.push(...group)
  }
  return out
}

const stamp = (v: string | null) => formatPhtDateTime(v, 'mediumSeconds', { fallback: '' })

export function dtrRawColumns(ctx: DtrRawLabels & {
  /** auth user id → display name (employees.user_id → full_name). */
  actorNameById: ReadonlyMap<string, string>
}): CsvColumn<DtrRawEntry>[] {
  return [
    { header: 'Work Date', accessor: (e) => e.work_date },
    { header: 'Guard Code', accessor: (e) => e.employees?.guard_code ?? '' },
    { header: 'Guard Name', accessor: (e) => e.employees?.full_name ?? '' },
    { header: 'Detachment', accessor: (e) => ctx.detachmentNameById.get(e.detachment_id) ?? '' },
    { header: 'Group', accessor: (e) => ctx.groupLabelById.get(e.detachment_id) ?? '' },
    { header: 'Shift', accessor: (e) => e.shift ?? '' },
    { header: 'Time In', accessor: (e) => stamp(e.time_in) },
    { header: 'Time Out', accessor: (e) => stamp(e.time_out) },
    { header: 'Hours', accessor: (e) => dtrEntryHours(e) },
    { header: 'Status', accessor: (e) => e.status },
    { header: 'Extension', accessor: (e) => (e.is_extension ? 'Yes' : 'No') },
    { header: 'Confirmed At', accessor: (e) => stamp(e.confirmed_at) },
    { header: 'Confirmed By', accessor: (e) => (e.confirmed_by ? ctx.actorNameById.get(e.confirmed_by) ?? '' : '') },
    { header: 'Manually Edited At', accessor: (e) => stamp(e.manually_edited_at) },
    {
      header: 'Edit Reason',
      accessor: (e) =>
        [e.edit_reason_code, e.edit_reason_detail].filter((x) => !!x).join(': '),
    },
    { header: 'Flag', accessor: (e) => e.flag_type ?? '' },
  ]
}

/** The raw rows as the grid's per-detachment/guard/date cell map (a later row for the same day wins, like the page). */
export function dtrRawEntriesByDet(entries: readonly DtrRawEntry[]): DarEntriesByDet {
  const out: DarEntriesByDet = new Map()
  for (const e of entries) {
    const byGuard = out.get(e.detachment_id) ?? new Map()
    const byDate = byGuard.get(e.guard_id) ?? new Map()
    byDate.set(e.work_date, e)
    byGuard.set(e.guard_id, byDate)
    out.set(e.detachment_id, byGuard)
  }
  return out
}

/** Stable, readable order: date, branch, guard, then id (so reruns diff cleanly). */
export function sortDtrRawEntries(
  entries: readonly DtrRawEntry[],
  detachmentNameById: ReadonlyMap<string, string>,
): DtrRawEntry[] {
  return [...entries].sort((a, b) =>
    a.work_date.localeCompare(b.work_date)
    || (detachmentNameById.get(a.detachment_id) ?? '').localeCompare(detachmentNameById.get(b.detachment_id) ?? '')
    || (a.employees?.full_name ?? '').localeCompare(b.employees?.full_name ?? '')
    || a.id.localeCompare(b.id))
}

export function buildDtrRawCsv(
  entries: readonly DtrRawEntry[],
  ctx: DtrRawLabels & { actorNameById: ReadonlyMap<string, string> },
  filters: DtrRawFilters = {},
): string {
  const kept = sortDtrRawEntries(filterDtrRawEntries(entries, ctx, filters), ctx.detachmentNameById)
  return toCsv(dtrRawColumns(ctx), kept)
}

/**
 * Every dtr_entries row for `detachmentIds` with work_date in [from, to], plus the no-post Day-Offs (detachment_id NULL, store = the guard's home store) the grid
 * shows read-only under their home store's site. Both come from ONE database function call (one statement, one snapshot; no chunking or paging,
 * lib/dmc/home-store-dayoffs.ts), so an entry that flips between the two forms mid-export is never missed or doubled. `homeStoreDayOffs` are raw rows with `detachment_id` set to that
 * site, so the file keeps the guards the Day-off chip keeps on screen. THROWS on a query error: a short file must never pass
 * for a complete one.
 */
export async function loadDtrRawEntries(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  detachmentIds: string[],
  window: { from: string; to: string },
): Promise<{ entries: DtrRawEntry[]; homeStoreDayOffs: DtrRawEntry[] }> {
  const { own, placed } = await loadSiteAndHomeStoreEntries<DtrRawEntry & { store_id: string | null }>(supabase, {
    visibleIds: detachmentIds, periodStart: window.from, periodEnd: window.to,
  })
  return { entries: own, homeStoreDayOffs: placed.map(({ detachmentId, entry }) => ({ ...entry, detachment_id: detachmentId })) }
}

/** auth user id → full name, for the "Confirmed By" column. */
export async function loadActorNames(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userIds: string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(userIds)]
  const rows = await selectAllInChunks<{ user_id: string | null; full_name: string | null }>(ids, (chunk) =>
    supabase.from('employees').select('user_id, full_name').in('user_id', chunk))
  const out = new Map<string, string>()
  for (const r of rows) if (r.user_id) out.set(r.user_id, r.full_name ?? '')
  return out
}
