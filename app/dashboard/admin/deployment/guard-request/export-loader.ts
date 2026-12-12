// app/dashboard/admin/deployment/guard-request/export-loader.ts
//
// Full-filtered export loader for the Guard Request queue (Task 19a).
// Re-runs the page query WITHOUT pagination, paging through ALL matching
// rows (no row cap) via fetchAllRows. Consumed by the export button in the
// queue shell — invoked on demand via the export-actions server action, so
// the full list is no longer eager-serialized into every page render.
//
// Filters mirrored from page.tsx / the portal Records params
// (lib/guard-requests/records-params.ts — same semantics as
// lib/guard-requests/records-query.ts):
//   - `det`       → detachment_id equality
//   - `type`      → request_type equality
//   - `status`    → status equality
//   - `startDate` → start_date >= startDate
//   - `endDate`   → start_date <= endDate (BOTH ends filter the request's
//                   start_date column, matching loadRequestRecords)
//   - `q`         → PostgREST referencedTable .ilike filter on employees embed
//                   (same token strategy as the page — tokenizeEmployeeSearch)
//   - `tab`       → when tab=queue (default) a 30-day created_at cutoff is
//                   applied to approved/cancelled (pending and flagged always
//                   export), matching the page's rolling window. tab=all
//                   removes the cutoff (the portal Records table always
//                   passes tab=all). tab=calendar is not an export surface.
//
// Intentionally NOT mirrored:
//   - Per-status pagination (the export pages through every match).
//   - Per-page / sort (export ordered by filed_at desc, natural queue order).
//
// `scopeIds` (optional) — supervisor-portal scoping. When provided, ANDed
// onto the base query as `.in('detachment_id', scopeIds)` (guard_requests
// has a top-level detachment_id column, same one the `det` filter above
// targets). The admin queue (guard-request export-actions.ts) never passes
// it; only the portal export actions
// (app/dashboard/supervisors-portal/movements-requests/export-actions.ts) do,
// after re-deriving the caller's scope server-side.
//
// Client-safe column definitions / types live in export-columns.ts (no server
// imports there) so the GuardRequestClient can import them without pulling
// next/headers into the browser bundle.

import { createClient } from '@/lib/supabase/server'
import { tokenizeEmployeeSearch } from '@/lib/employee-search-tokens'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
export type { GuardRequestExportRow } from './export-columns'
export { exportColumns, exportFilename } from './export-columns'
import type { GuardRequestExportRow } from './export-columns'
import { queueCutoffApplies } from './guard-request-config'

// ── Main loader ──────────────────────────────────────────────────────────────

export async function loadAllForExport(params: {
  searchParams?: Record<string, string | undefined>
  /** Supervisor-portal scope — intersected via `.in('detachment_id', …)`.
   *  null/undefined = no scoping (admin export). */
  scopeIds?: string[] | null
}): Promise<GuardRequestExportRow[]> {
  const sp = params.searchParams ?? {}
  const scopeIds = params.scopeIds ?? null

  // Tab — queue (default) applies 30-day cutoff; all shows full history.
  const tab = sp.tab === 'all' ? 'all' : 'queue'
  const cutoffIso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()

  const det        = sp.det?.trim()       || null
  const type       = sp.type?.trim()      || null
  const status     = sp.status?.trim()    || null
  const startDate  = sp.startDate?.trim() || null
  const endDate    = sp.endDate?.trim()   || null
  const searchTerm = sp.q?.trim()         ?? ''
  const searchTokens = tokenizeEmployeeSearch(searchTerm)
  const hasSearch    = searchTokens.length > 0

  // Switch to !inner on the employees embed when a search is active so
  // PostgREST's referencedTable filter actually narrows parent rows.
  const guardEmbed = hasSearch
    ? 'employees!subject_guard_id!inner(full_name, guard_code)'
    : 'employees!subject_guard_id(full_name, guard_code)'

  const supabase = await createClient()

  // Fresh filtered query per page (builders are single-use); fetchAllRows
  // pages through all matches with no row cap (no `.range()` here).
  const buildQuery = () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let query = (supabase as any)
      .from('guard_requests')
      .select(
        `id, request_type, status, subject_guard_id,
         start_date, end_date, filed_at, created_at, reason, admin_note,
         ${guardEmbed},
         detachments!detachment_id(name)`,
      )
      .order('filed_at', { ascending: false })

    // Same window as the page (queueCutoffApplies): without a status filter, pending/flagged rows pass whatever their age.
    if (tab === 'queue') {
      query = status
        ? queueCutoffApplies(tab, status) ? query.gte('created_at', cutoffIso) : query
        : query.or(`created_at.gte.${cutoffIso},status.in.(pending,flagged)`)
    }
    if (det)         query = query.eq('detachment_id', det)
    if (type)        query = query.eq('request_type', type)
    if (status)      query = query.eq('status', status)
    // Both ends filter start_date — matching loadRequestRecords' semantics.
    if (startDate)   query = query.gte('start_date', startDate)
    if (endDate)     query = query.lte('start_date', endDate)
    // wide-scope-ok: scopeIds is supervisor-portal only (max 26); null for admins, so the filter is skipped
    if (scopeIds)    query = query.in('detachment_id', scopeIds)

    if (hasSearch) {
      // Mirror the page's per-token .or() with referencedTable so multi-word
      // searches ("Zufono Digu") work AND together across the embed.
      for (const t of searchTokens) {
        query = query.or(
          `guard_code.ilike.%${t}%,full_name.ilike.%${t}%`,
          { referencedTable: 'employees' },
        )
      }
    }
    return query
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rawRows = await fetchAllRows<any>(buildQuery)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return rawRows.map((r: any) => {
    const guard = r.employees as { full_name?: string | null; guard_code?: string | null } | null
    const det   = r.detachments as { name?: string | null } | null
    return {
      guard_code:   guard?.guard_code ?? '',
      guard_name:   guard?.full_name  ?? '—',
      request_type: r.request_type   ?? '',
      detachment:   det?.name        ?? '—',
      status:       r.status         ?? '',
      start_date:   r.start_date     ?? '',
      end_date:     r.end_date       ?? '',
      reason:       r.reason         ?? '',
      admin_note:   r.admin_note     ?? '',
      filed_at:     r.filed_at       ?? '',
      created_at:   r.created_at     ?? '',
    }
  })
}
