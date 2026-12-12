// app/dashboard/admin/deployment/expiring-files/overview/renewed-actions.ts
'use server'

// Client-side fetch path for the "Renewed guards" window toggle + pagination.
//
// Same motivation as drill-actions.ts: switching 7d/14d/30d or turning a page
// used to be a `router.push('?rw=…')`, which re-ran EVERY Overview loader for
// one table page (page size and column sort are arguments now too). This action runs just that one query, so the section
// re-fills in place behind a skeleton while the rest of the tab sits still.
// `?rw`/`?rpage`/`?rsrc` are still written to the URL (history.replaceState) so deep
// links keep working — page.tsx server-renders the first page.
//
// The per-source counts depend on the window ONLY, so the client passes `withCounts: false` for a page turn or
// source-chip change inside the same window; the counts RPC is then skipped and `counts` is omitted from the result
// (undefined = "not read, keep yours"; null = read failed, hide the breakdown).

import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { parseRenewalSource } from '@/lib/doc201/renewal-events'
import { loadRenewedPage, loadRenewedSourceCounts, type RenewedPageRow, type RenewedSourceCounts } from './queries'
import { parseRenewedCopy, parseRenewedDocView, parseRenewedPerPage, parseRenewedSort } from './renewed-sort'

export type RenewedWindowDays = 7 | 14 | 30

/** A failed read is an error the section shows with a Retry, never an empty page. */
const LOAD_FAILED = { error: 'Could not load renewals. Please try again.' } as const

export async function loadRenewedPageAction(
  windowDays: number,
  page: number,
  source?: string | null,
  perPage?: number,
  /** `key:dir` (same shape as ?rsort); anything outside the allowlist means the default order. */
  sort?: string | null,
  withCounts?: boolean,
  /** Copy chip (?rcopy: hard_missing | soft_missing | promise_overdue; the URL values stay, the chips read No hard copy / No current scan / Past due date); anything else means all. The client sends it only when set. */
  copy?: string | null,
  /** Document chip (?rdoc: lesc | clearances | clinic | neuro | drug); anything else means all documents. The client sends it only when set. */
  doc?: string | null,
): Promise<{ ok: true; rows: RenewedPageRow[]; total: number; page: number; counts?: RenewedSourceCounts | null; copyUnavailable?: boolean } | { error: string }> {
  const access = await getAdminAccess()
  if (!access || !canViewSection(access, 'deployment')) {
    return { error: 'You do not have access to Deployment records.' }
  }

  // Rate-limit per user (default_server_action bucket), keeping the
  // `{ error: string }` shape the section renders inline — same direct-gate
  // pattern as the sibling drill-actions.ts.
  const limit = await gate('default_server_action', `user:${access.userId}`, {
    userId: access.userId, resourceType: 'doc201_renewed_page',
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  // Never trust the client with any of the values — clamp to the allowed set (an unknown source means all).
  const w: RenewedWindowDays = windowDays === 7 || windowDays === 30 ? windowDays : 14
  const p = Number.isInteger(page) && page >= 1 ? page : 1
  const src = parseRenewalSource(source)
  const pp = parseRenewedPerPage(perPage)
  const s = parseRenewedSort(sort)
  const cf = parseRenewedCopy(copy)
  const dv = parseRenewedDocView(doc)
  const docOpts = dv === 'all' ? {} : { docView: dv }
  const readCounts = withCounts !== false // strict: anything but an explicit false reads them

  try {
    // The breakdown depends on the window only; it never fails the page (null = hide it).
    // `page` is the page actually served — a page past the end comes back clamped to the last one.
    if (!readCounts) {
      const { rows, total, page: served, copyUnavailable, failed } = await loadRenewedPage({ windowDays: w, page: p, perPage: pp, source: src, sort: s, ...(cf ? { copy: cf } : {}), ...docOpts })
      if (failed) return LOAD_FAILED
      return { ok: true, rows, total, page: served, ...(copyUnavailable ? { copyUnavailable } : {}) }
    }
    const [{ rows, total, page: served, copyUnavailable, failed }, counts] = await Promise.all([
      loadRenewedPage({ windowDays: w, page: p, perPage: pp, source: src, sort: s, ...(cf ? { copy: cf } : {}), ...docOpts }),
      dv === 'all' ? loadRenewedSourceCounts(w) : loadRenewedSourceCounts(w, { docView: dv }),
    ])
    if (failed) return LOAD_FAILED
    return { ok: true, rows, total, page: served, counts, ...(copyUnavailable ? { copyUnavailable } : {}) }
  } catch (e: any) {
    console.error('[doc201] loadRenewedPageAction', { error: e })
    return LOAD_FAILED
  }
}
