// lib/timesheet/list.ts
//
// The list of stores, built on the server from the store rows and each store's worked-out state. Pure. Everything sent on is built field
// by field, and everything starts from the stores served in the half month.
import { formatGroupLabel } from '@/lib/store-groups/label'
import { UNASSIGNED, type ListStore, type SaGroupRow, type StoreSummary, type Viewer, type WaitingItem } from './filters'
import { halfOf, prevHalf } from './half-month'
import { servedStores, type StoreState } from './store-state'
import type { StoreRead, StoreRow } from './types'

const saName = (sa: StoreRow['sas'][number] | undefined): string => sa?.name ?? 'Name not on file'

export function toSummary(read: StoreRead, state: StoreState, print: string): StoreSummary {
  const onLines = new Set(state.lines.map((l) => l.guardId))
  const { period, silent } = read.facts
  return {
    status: state.status,
    counts: { ...state.counts },
    silentIds: silent.filter((s) => !s.sounded_now && onLines.has(s.guard_id)).map((s) => s.guard_id),
    counted: state.lines.reduce((n, l) => n + l.total, 0),
    ordered: state.shifts.some((s) => s.orderedHours === null) ? null : state.shifts.reduce((n, s) => n + (s.orderedHours ?? 0), 0),
    guards: [...onLines].flatMap((id) => (read.names[id] ? [read.names[id]] : [])),
    checkedBy: period?.checked_by ?? null,
    checkedAt: period?.checked_at ?? null,
    copiedBy: period?.copied_by ?? null,
    copiedAt: period?.copied_at ?? null,
    print,
  }
}

function listStore(row: StoreRow, summaries: Map<string, StoreSummary>): ListStore {
  const covered = row.level === 'cover'
  return {
    id: row.id,
    name: row.name,
    area: row.area,
    storeGroup: row.store_group === null ? null : String(row.store_group),
    storeGroupLabel: row.store_group === null ? null : formatGroupLabel(row.store_group, row.store_group_name),
    type: row.type,
    compare: !covered && row.compare,
    also: covered ? [] : row.sas.slice(1).map(saName),
    coverDates: covered ? (row.cover_dates ?? []) : null,
    summary: covered ? null : (summaries.get(row.id) ?? null),
  }
}

/** A store counts once, under its first SA. A covered store stands apart. */
export function buildList(rows: StoreRow[], summaries: Map<string, StoreSummary>, viewer: Viewer): SaGroupRow[] {
  const served = servedStores(rows)
  const groups = new Map<string, SaGroupRow>()
  for (const row of served.filter((r) => r.level !== 'cover')) {
    const owner = row.sas[0]
    const [key, kind, name]: [string, SaGroupRow['kind'], string] = !viewer.seesAll
      ? ['mine', 'mine', 'My stores']
      : owner
        ? [owner.employee_id, 'sa', saName(owner)]
        : [UNASSIGNED, 'unassigned', 'Unassigned']
    if (!groups.has(key)) groups.set(key, { key, kind, name, stores: [] })
    groups.get(key)!.stores.push(listStore(row, summaries))
  }
  const sorted = [...groups.values()].sort(
    (a, b) => Number(a.kind === 'unassigned') - Number(b.kind === 'unassigned') || a.name.localeCompare(b.name) || a.key.localeCompare(b.key),
  )
  const covered = served.filter((r) => r.level === 'cover')
  if (covered.length) {
    sorted.push({ key: 'covered', kind: 'covered', name: 'Stores I cover', stores: covered.map((r) => listStore(r, summaries)) })
  }
  return sorted
}

/** The served stores the address asks for. `unknownSa`: that SA holds no store here, so nothing at all is read. */
export function listedStores(rows: StoreRow[], sa: string | null): { rows: StoreRow[]; unknownSa: boolean } {
  const served = servedStores(rows)
  if (!sa) return { rows: served, unknownSa: false }
  if (sa === UNASSIGNED) return { rows: served.filter((r) => r.level !== 'cover' && !r.sas.length), unknownSa: false }
  if (!served.some((r) => r.sas.some((s) => s.employee_id === sa))) return { rows: [], unknownSa: true }
  return { rows: served.filter((r) => r.sas[0]?.employee_id === sa), unknownSa: false }
}

/** The choices of the SA filter: each store's first SA, then Unassigned when a store has none. */
export function saOptions(rows: StoreRow[]): { id: string; name: string }[] {
  const held = servedStores(rows).filter((r) => r.level !== 'cover')
  const byId = new Map(held.flatMap((r) => (r.sas[0] ? [[r.sas[0].employee_id, saName(r.sas[0])] as const] : [])))
  const options = [...byId].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
  return held.some((r) => !r.sas.length) ? [...options, { id: UNASSIGNED, name: 'Unassigned' }] : options
}

export const uncheckedCount = (rows: StoreRow[]): number =>
  servedStores(rows).filter((r) => r.level !== 'cover' && !r.checked_at).length

/** The half month just ended while the viewer still has unchecked stores there, else the current one. */
export function defaultHalf(today: string, unchecked: number): string {
  const current = halfOf(today)
  return unchecked > 0 ? prevHalf(current) : current
}

/**
 * For the head SA and head office: what waits for somebody in the stores read, with who can answer. A request both of its stores show is
 * listed once. An SA's own line is worked out from the store's SAs: the read marks only the VIEWER's own guards.
 */
export function waitingItems(
  reads: StoreRead[],
  states: Map<string, StoreState>,
  viewer: Viewer & { rows: StoreRow[] },
): WaitingItem[] {
  if (!viewer.seesAll) return []
  const items = new Map<string, WaitingItem>()
  const rows = new Map(viewer.rows.map((r) => [r.id, r]))

  for (const read of reads) {
    const state = states.get(read.detachment_id)
    const row = rows.get(read.detachment_id)
    if (!state || !row) continue
    const at = { storeId: row.id, storeName: row.name }
    const nameOf = (guardId: string | null) => (guardId ? (read.names[guardId] ?? 'Name not on file') : null)

    for (const item of state.items) {
      if (item.kind === 'own_line') {
        const key = `own|${row.id}|${item.guardId}`
        items.set(key, { key, ...at, what: 'own_line', guardName: nameOf(item.guardId), date: null, shift: null, by: 'other', held: false })
      }
      if (item.kind !== 'waiting') continue
      const request = read.facts.requests.find((q) => q.id === item.requestId)
      // The store that asked names the item; the other store's read adds nothing.
      if (request && items.has(request.id) && request.detachment_id !== read.detachment_id) continue
      const line = state.lines.find((l) => l.guardId === item.guardId)
      const day = item.date ? line?.days[state.dates.indexOf(item.date)] : undefined
      const what = request?.kind ?? (day?.mark === 'waiting' ? day.kind : null)
      const office = what === 'over_order' || what === 'repeat_fill'
      const key = request?.id ?? `day|${row.id}|${item.guardId}|${item.date}|${item.shift}`
      items.set(key, {
        key, ...at, what, guardName: nameOf(item.guardId), date: item.date, shift: item.shift,
        by: (request && read.answers[request.id]?.by) || (office ? 'office' : 'head_sa'),
        held: request?.status === 'held',
      })
    }

    const sas = new Set(row.sas.map((s) => s.employee_id))
    const saved = new Set(read.facts.days.map((d) => `${d.guard_id}|${d.work_date}`))
    for (const line of state.lines) {
      const key = `own|${row.id}|${line.guardId}`
      if (!sas.has(line.guardId) || items.has(key)) continue
      const open = line.days.some(
        (d, i) => d.mark !== 'coming' && d.mark !== 'blank' && !saved.has(`${line.guardId}|${state.dates[i]}`),
      )
      if (open) {
        items.set(key, { key, ...at, what: 'own_line', guardName: nameOf(line.guardId), date: null, shift: null, by: 'head_sa', held: false })
      }
    }
  }
  return [...items.values()]
}
