import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import {
  TRASH_TABS, trashTabConfig, type TrashTabKey,
} from './config'
import { sanitizeSearch, pageOffset, PAGE_SIZE, buildOrParts } from './search'

export type TrashCounts = Record<TrashTabKey, number>

function zeroCounts(): TrashCounts {
  return Object.fromEntries(TRASH_TABS.map((t) => [t.key, 0])) as TrashCounts
}

/** Total soft-deleted rows per tab (unfiltered) — the tab count badges. */
export async function loadTrashCounts(): Promise<TrashCounts> {
  if (!hasAdminClient()) return zeroCounts()
  const admin = createAdminClient()
  const results = await Promise.all(
    TRASH_TABS.map((t) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (admin as any)
        .from(t.table)
        .select('id', { count: 'exact', head: true })
        .not('deleted_at', 'is', null),
    ),
  )
  const out = zeroCounts()
  results.forEach((r: { error: unknown; count: number | null }, i) => {
    out[TRASH_TABS[i].key] = r.error ? 0 : r.count ?? 0
  })
  return out
}

export type TrashPageResult = {
  rows: Record<string, unknown>[]
  total: number
  deleterNames: Record<string, string>
}

/** Resolve up to 50 related-record ids whose name matches the query. Capped
 *  well under the 100-UUID `.in()` URL-length trap (CLAUDE.md). */
async function resolveNameIds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  ref: { relTable: string; nameCol: string },
  q: string,
): Promise<string[]> {
  const { data } = await admin
    .from(ref.relTable)
    .select('id')
    .ilike(ref.nameCol, `%${q}%`)
    .limit(50)
  return ((data ?? []) as { id: string }[]).map((r) => r.id)
}

/** Load one page of an active tab: filtered by search + deleted-date range,
 *  ordered newest-deleted-first, paginated 50/page, with deleter names. */
export async function loadTrashPage(opts: {
  kind: TrashTabKey
  page: number
  q: string
  from: string
  to: string
}): Promise<TrashPageResult> {
  if (!hasAdminClient()) return { rows: [], total: 0, deleterNames: {} }
  const cfg = trashTabConfig(opts.kind)
  const admin = createAdminClient()

  // Resolve the search filter once (name-ref id lookups are bounded to 50).
  const q = sanitizeSearch(opts.q)
  let orExpr: string | null = null
  if (q) {
    const resolved = await Promise.all(
      cfg.nameRefs.map(async (ref) => ({
        fkCol: ref.fkCol,
        ids: await resolveNameIds(admin, ref, q),
      })),
    )
    const orParts = buildOrParts(cfg.textCols, q, resolved)
    // No text columns and every name lookup came back empty -> nothing matches.
    if (orParts.length === 0) return { rows: [], total: 0, deleterNames: {} }
    orExpr = orParts.join(',')
  }

  // Shared filters (trashed-only, search, deleted-date range). Applied to BOTH
  // the count query and the data query so they stay in lockstep.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const applyFilters = (query: any) => {
    query = query.not('deleted_at', 'is', null)
    if (orExpr) query = query.or(orExpr)
    // PHT-day bounds (CLAUDE.md invariant #5: phtDayBoundsUtc).
    if (opts.from) query = query.gte('deleted_at', phtDayBoundsUtc(opts.from).gteUtc)
    if (opts.to) query = query.lte('deleted_at', phtDayBoundsUtc(opts.to).lteUtc)
    return query
  }

  // Total is computed with a dedicated head count (NO range) so an over-range
  // page (e.g. after a bulk action empties the last page) still reports the
  // TRUE count — the page-level clamp/redirect relies on this being accurate.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { count } = await applyFilters(
    (admin as any).from(cfg.table).select('id', { count: 'exact', head: true }),
  )
  const total = count ?? 0

  const offset = pageOffset(opts.page)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await applyFilters(
    (admin as any).from(cfg.table).select(cfg.select).order('deleted_at', { ascending: false }),
  ).range(offset, offset + PAGE_SIZE - 1)
  const rows = (data ?? []) as Record<string, unknown>[]

  const deleterIds = Array.from(
    new Set(rows.map((r) => r.deleted_by).filter(Boolean)),
  ) as string[]
  let deleterNames: Record<string, string> = {}
  if (deleterIds.length) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: profs } = await (admin as any)
      .from('profiles')
      .select('id, full_name')
      .in('id', deleterIds)
    deleterNames = Object.fromEntries(
      ((profs ?? []) as { id: string; full_name: string }[]).map((p) => [p.id, p.full_name]),
    )
  }

  return { rows, total, deleterNames }
}
