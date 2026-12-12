/** The 1-based page of a Manage Users table that holds `id`, given the ids in their shown (filtered + sorted) order; null when it is not in the list. */
export function pageOfRow(ids: readonly string[], id: string, pageSize: number): number | null {
  const idx = ids.indexOf(id)
  return idx < 0 ? null : Math.floor(idx / pageSize) + 1
}
