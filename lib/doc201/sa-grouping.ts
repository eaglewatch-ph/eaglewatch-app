// lib/doc201/sa-grouping.ts
//
// One row per SA for the chain stores (clients with `gapless_store_groups`) of the Overview's two per-detachment tables ("Expired — by
// detachment" and "Hard copies outstanding → By detachment"). Pure and client-safe: no clock, no server imports, plain data only.
//
// The SERVER decides which detachments belong to which (client, SA) group (sa-grouping-server.ts: the flag + the one SQL SA key through
// loadSaBuckets) and hands the result across the RSC boundary as a plain `SaGroupMap`. This file only does the table arithmetic over it:
//   groupRows     rows -> top-level entries (a group per (client, SA) for mapped detachments, a flat entry for everything else)
//   sortEntries   top-level entries and each group's children sort by the same comparator
//   pageEntries   paging counts TOP-LEVEL entries only (expanded children never use up page slots)
// With the switch OFF, an empty map or a failed load, every row is its own flat entry and the output is the plain row list.

/** What a grouped detachment belongs to: a stable key and the row label ("McDonalds · SA name"). */
export interface SaGroupInfo { key: string; label: string }

/** detachment id -> its group. Absent = a normal flat row. A plain object, not a Map: it crosses the server -> client boundary. */
export type SaGroupMap = Readonly<Record<string, SaGroupInfo | undefined>>

/** The "N stores" text of a group row. */
export const storeCountLabel = (n: number): string => `${n} store${n === 1 ? '' : 's'}`

/** The notice shown (and the flat list kept) when the SA keys could not be loaded. Mirrors the manhour report's "SA headings could not be loaded". */
export const SA_GROUPS_ERROR_NOTICE = 'SA headings could not be loaded; chain stores are shown one row per store for now.'

/** A top-level row of a grouped table: a flat detachment (`children` null) or an SA group (`row` is the aggregate of `children`). */
export interface TopEntry<T> {
  /** Unique within the table: the group key, or `row:<id|index>` for a flat entry. */
  key: string
  /** The group's row label; null for a flat entry. */
  label: string | null
  row: T
  children: T[] | null
}

/** What a comparator sees: a top-level entry, or a child of a group (children null, label null). */
export type SortNode<T> = Pick<TopEntry<T>, 'label' | 'row' | 'children'>

export interface GroupOptions<T> {
  idOf: (row: T) => string | null
  groups: SaGroupMap | null | undefined
  /** The switch. False = every row stays a flat entry. */
  enabled: boolean
  /** Builds the aggregate row of a group from its (already filtered) children. */
  aggregate: (children: T[], info: SaGroupInfo) => T
}

/**
 * Rows -> top-level entries, in first-appearance order (a group sits where its first member was; members keep their input order).
 * Pass the rows already filtered (the document-type filter applies to children BEFORE this, so a group exists only while some child is
 * shown and its aggregate uses the filtered children).
 */
export function groupRows<T>(rows: readonly T[], opts: GroupOptions<T>): TopEntry<T>[] {
  const { idOf, groups, enabled, aggregate } = opts
  const out: Array<TopEntry<T> | { key: string; info: SaGroupInfo; members: T[] }> = []
  const byKey = new Map<string, { key: string; info: SaGroupInfo; members: T[] }>()
  rows.forEach((row, i) => {
    const id = idOf(row)
    const info = enabled && id ? groups?.[id] : undefined
    if (!info) {
      out.push({ key: `row:${id ?? `i${i}`}`, label: null, row, children: null })
      return
    }
    let g = byKey.get(info.key)
    if (!g) {
      g = { key: info.key, info, members: [] }
      byKey.set(info.key, g)
      out.push(g)
    }
    g.members.push(row)
  })
  return out.map((e) => {
    if ('members' in e) return { key: e.key, label: e.info.label, row: aggregate(e.members, e.info), children: e.members }
    return e
  })
}

/**
 * Sorts the top-level entries AND each group's children with the same comparator. `compare` returns the final order (direction included);
 * a tie keeps the input position, so equal rows never reverse when the direction flips (the tables' existing rule).
 */
export function sortEntries<T>(entries: readonly TopEntry<T>[], compare: (a: SortNode<T>, b: SortNode<T>) => number): TopEntry<T>[] {
  const stable = <X>(items: readonly X[], cmp: (a: X, b: X) => number): X[] =>
    items.map((x, i) => ({ x, i })).sort((a, b) => cmp(a.x, b.x) || a.i - b.i).map((d) => d.x)
  const leaf = (row: T): SortNode<T> => ({ label: null, row, children: null })
  return stable(entries, compare).map((e) => (
    e.children ? { ...e, children: stable(e.children, (a, b) => compare(leaf(a), leaf(b))) } : e
  ))
}

/** The 1-based page of an already-ordered entry list; the page is clamped. Counts top-level entries only. */
export function pageEntries<T>(entries: readonly T[], page: number, perPage: number): T[] {
  const last = Math.max(1, Math.ceil(entries.length / perPage))
  const p = Math.min(Math.max(1, page), last)
  return entries.slice((p - 1) * perPage, p * perPage)
}

/** Every detachment row of the entries, in display order (a group contributes its children). */
export const flattenEntries = <T>(entries: readonly TopEntry<T>[]): T[] => entries.flatMap((e) => e.children ?? [e.row])

/** The 0-based index of the entry holding the row `isIt` matches, or -1. */
export function entryIndexOf<T>(entries: readonly TopEntry<T>[], isIt: (row: T) => boolean): number {
  return entries.findIndex((e) => (e.children ? e.children.some(isIt) : isIt(e.row)))
}

/** Group keys that hold a row `isIt` matches (a pre-selected store starts with its group expanded). */
export function groupKeysHolding<T>(entries: readonly TopEntry<T>[], isIt: (row: T) => boolean): string[] {
  return entries.flatMap((e) => (e.children && e.children.some(isIt) ? [e.key] : []))
}

/** Tick state of a group's checkbox from its children's ids: all ticked, some (indeterminate) or none. */
export function groupTickState(ids: readonly string[], ticked: ReadonlySet<string>): { all: boolean; some: boolean } {
  const n = ids.filter((id) => ticked.has(id)).length
  const all = ids.length > 0 && n === ids.length
  return { all, some: n > 0 && !all }
}

/** The set after a group's box is clicked: every store ticked unless all already were (then every store unticked). */
export function toggleGroupTicks(ids: readonly string[], ticked: ReadonlySet<string>): Set<string> {
  const next = new Set(ticked)
  const { all } = groupTickState(ids, ticked)
  for (const id of ids) {
    if (all) next.delete(id)
    else next.add(id)
  }
  return next
}

/** Grouping is only on offer when at least one shown row maps to a group. */
export function hasAnyGroup<T>(rows: readonly T[], idOf: (row: T) => string | null, groups: SaGroupMap | null | undefined): boolean {
  if (!groups) return false
  return rows.some((r) => { const id = idOf(r); return !!id && !!groups[id] })
}
