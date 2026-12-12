// components/stats/list-row-key.ts
// A stable React key for the drawer list rows on both statistics dashboards.
//
// Both panels used `key={r.label}` — the text drawn in the first column. That is not an
// identity, and the two ways it fails are already documented on these dashboards:
//   · A LABEL IS NOT UNIQUE. `bucketLabel` prints "15 Jul" for 15 July of every year, so
//     any period list whose window outruns its grouping repeats labels — measured live on
//     the CI flow card's `open` drill, 3,651 day rows with React duplicate-key warnings
//     (which is why that list is terminal now). Two sites can also share a display name
//     while being different detachments, and a `?? 'No site'` / `?? 'Unknown'` fallback
//     collapses every null onto one string by construction.
//   · A LABEL IS NOT STABLE. Both panels re-render the same list under a search box, and
//     the UIR panel also sorts it. React keyed by a colliding label reuses the wrong row's
//     DOM — which, on a row that is a CONTROL, means the activation handler can end up
//     attached to a different cohort than the text beside it.
//
// So the key is the row's real identity: the DRILL it opens. Rows that open nothing fall
// back to the label (those lists are hand-written literals — `ages`, `filing` — where the
// labels are unique by construction). A collision surviving both is still made unique with
// an ordinal, so React can never see a duplicate whatever a future list does.
//
// Keys are assigned in SOURCE order, before filtering and sorting, and travel with the row
// — so a row keeps its key when the user types in the search box or flips the sort, which
// is the whole point of a key.

/** Structurally what both dashboards' `Drill` types are; neither is imported, to keep this shared. */
type AnyDrill = { key: string; value: string }

export type KeyableListRow = { label: string; drill?: AnyDrill | AnyDrill[] }

/** The identity half, exported for the test that proves two rows with one label differ. */
export function listRowIdentity(row: KeyableListRow): string {
  if (!row.drill) return `label:${row.label}`
  const steps = Array.isArray(row.drill) ? row.drill : [row.drill]
  // An empty array is not an identity — it is the same "no drill" as undefined.
  if (steps.length === 0) return `label:${row.label}`
  return steps.map((d) => `${d.key}=${d.value}`).join('|')
}

/** The list, each row carrying the `rowKey` its <TableRow> should use. */
export function withRowKeys<T extends KeyableListRow>(rows: readonly T[]): (T & { rowKey: string })[] {
  const seen = new Map<string, number>()
  return rows.map((r) => {
    const id = listRowIdentity(r)
    const n = seen.get(id) ?? 0
    seen.set(id, n + 1)
    return { ...r, rowKey: n === 0 ? id : `${id}#${n}` }
  })
}
