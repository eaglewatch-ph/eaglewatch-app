// lib/guard-requests/sort.ts
//
// Shared column-sort applier for readers over v_guard_request_queue —
// extracted from the admin queue page (app/dashboard/admin/deployment/
// guard-request/page.tsx) so the scoped portal reader
// (lib/guard-requests/records-query.ts) and the Task-6 table headers share
// one sort-key contract. Pure module: safe to import from client components.
//
// Apply the column sort (?sort=key:dir) to a status query. All four sortable
// columns are plain columns on the v_guard_request_queue view — including
// the A–Z name sorts, which read guard_full_name / detachment_name directly
// (the previous `referencedTable` form ordered the to-one *embed*, a no-op that
// never reordered the parent rows). filed_at is the stable tiebreaker and the
// default when no sort is active. (Submitter is fan-out resolved, not a DB
// column, so it isn't sortable.)

import type { SortState } from '@/lib/queue-page/sort'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function applyRequestSort(q: any, sort: SortState) {
  const asc = sort?.dir === 'asc'
  if (sort?.key === 'type') {
    return q.order('request_type', { ascending: asc }).order('filed_at', { ascending: false })
  }
  if (sort?.key === 'date') {
    return q.order('start_date', { ascending: asc, nullsFirst: false }).order('filed_at', { ascending: false })
  }
  if (sort?.key === 'detachment') {
    return q.order('detachment_name', { ascending: asc, nullsFirst: false }).order('filed_at', { ascending: false })
  }
  if (sort?.key === 'guard') {
    return q.order('guard_full_name', { ascending: asc, nullsFirst: false }).order('filed_at', { ascending: false })
  }
  return q.order('filed_at', { ascending: false })
}
