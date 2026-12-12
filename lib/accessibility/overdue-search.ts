// The Overdue tab's By guard search: a guard is kept when the typed text appears in the guard's name or code (case and surrounding spaces ignored).

export function filterOverdueRowsByQuery<T extends { guardName: string | null; guardCode: string | null }>(rows: T[], q: string | null): T[] {
  const needle = (q ?? '').trim().toLowerCase()
  if (!needle) return rows
  return rows.filter((r) => (r.guardName ?? '').toLowerCase().includes(needle) || (r.guardCode ?? '').toLowerCase().includes(needle))
}
