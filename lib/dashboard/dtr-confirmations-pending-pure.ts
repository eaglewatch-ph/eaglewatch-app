// lib/dashboard/dtr-confirmations-pending-pure.ts
//
// Pure helpers behind the "DTR confirmations pending" card AND its drill page
// (/dashboard/admin/audit-log/dtr-confirmations/pending). Lives outside the
// `'use server'` action file because that file may only export async
// functions — and this is the part worth testing directly.
//
// HISTORY NOTE: this module used to aggregate ~6,000 RAW dtr_entries rows
// (aggregatePendingSites) — that one-row-per-site GROUP BY now lives in the
// `dtr_pending_sites` SQL RPC (migration 20260813120000). What remains pure
// here: accountable-party attachment, the card's reserved-slot pick, and the
// drill page's in-memory filter/sort.
import {
  accountablePartyByDetachment,
  type AssignmentRow,
} from '@/lib/detachment/accountable'

export type { AssignmentRow }

/** One pre-counted row from the `dtr_pending_sites` RPC. */
export interface PendingSiteCount {
  detachment_id: string
  detachment_name: string | null
  client_name: string | null
  area: string | null
  pending_cells: number
  /** MIN(work_date) among the site's unconfirmed cells, YYYY-MM-DD. */
  oldest_work_date: string
}

export interface PendingSite {
  detachmentId: string
  /** Detachment name, or '—' when the join came back empty. */
  name: string
  clientName: string | null
  area: string | null
  pendingCells: number
  oldestWorkDate: string
  /**
   * The site's accountable party: highest-ranking on-site command, else the
   * assigned Security Assistant. null when nobody at all is assigned.
   */
  accountable: string | null
  /** The accountable party's position; null exactly when `accountable` is. */
  accountablePosition: string | null
}

/**
 * Attach each pre-counted site's accountable party and rank worst backlog
 * first (name as a stable tiebreak).
 *
 * Guarantees carried over from the old raw-row aggregator, each one a bug an
 * earlier version shipped:
 * - **Unstaffed sites still appear**, with `accountable: null`.
 * - **The assigned SA counts as accountable** (command → SA → nobody, via
 *   `accountablePartyByDetachment` — precedence pinned by its own tests).
 *
 * `assignments` is expected to be pre-filtered to ACCOUNTABLE_POSITIONS;
 * support/unknown positions passed in anyway are ignored, never named.
 */
export function buildPendingSites(
  counts: PendingSiteCount[],
  assignments: AssignmentRow[],
): PendingSite[] {
  const accountableByDet = accountablePartyByDetachment(assignments)
  return counts
    .map((c) => {
      const party = accountableByDet.get(c.detachment_id) ?? null
      return {
        detachmentId: c.detachment_id,
        name: c.detachment_name ?? '—',
        clientName: c.client_name ?? null,
        area: c.area ?? null,
        pendingCells: Number(c.pending_cells),
        oldestWorkDate: c.oldest_work_date,
        accountable: party?.name ?? null,
        accountablePosition: party?.position ?? null,
      }
    })
    .sort((a, b) => b.pendingCells - a.pendingCells || a.name.localeCompare(b.name))
}

/** Drill-page filters. Empty/absent fields are no-ops. */
export function filterPendingSites(
  sites: PendingSite[],
  f: { q?: string; client?: string; area?: string },
): PendingSite[] {
  const q = (f.q ?? '').trim().toLowerCase()
  return sites.filter(
    (s) =>
      (!q ||
        s.name.toLowerCase().includes(q) ||
        (s.clientName ?? '').toLowerCase().includes(q) ||
        (s.accountable ?? '').toLowerCase().includes(q)) &&
      (!f.client || s.clientName === f.client) &&
      (!f.area || s.area === f.area),
  )
}

export type PendingSortKey = 'site' | 'client' | 'area' | 'accountable' | 'cells' | 'oldest'
export type PendingSort = { key: PendingSortKey; dir: 'asc' | 'desc' }

/**
 * Drill-page column sort. null → return the input as-is (the default
 * worst-backlog-first ranking from buildPendingSites). Nullable text columns
 * sort with nulls LAST in both directions — an unassigned site should never
 * float to the top just because the user flipped direction. Name + id
 * tiebreaks keep the order total, so pagination never drops rows.
 */
export function sortPendingSites(
  sites: PendingSite[],
  sort: PendingSort | null,
): PendingSite[] {
  if (!sort) return sites
  const m = sort.dir === 'asc' ? 1 : -1
  const cmpNullable = (a: string | null, b: string | null): number => {
    if (a === null && b === null) return 0
    if (a === null) return 1
    if (b === null) return -1
    return a.localeCompare(b) * m
  }
  const out = [...sites]
  out.sort((a, b) => {
    let c = 0
    switch (sort.key) {
      case 'site':        c = a.name.localeCompare(b.name) * m; break
      case 'client':      c = cmpNullable(a.clientName, b.clientName); break
      case 'area':        c = cmpNullable(a.area, b.area); break
      case 'accountable': c = cmpNullable(a.accountable, b.accountable); break
      case 'cells':       c = (a.pendingCells - b.pendingCells) * m; break
      case 'oldest':      c = a.oldestWorkDate.localeCompare(b.oldestWorkDate) * m; break
      default: {
        const _exhaustive: never = sort.key
        void _exhaustive
        break
      }
    }
    return c || a.name.localeCompare(b.name) || a.detachmentId.localeCompare(b.detachmentId)
  })
  return out
}

/**
 * Pick the card's visible rows (top `limit` by backlog) — but always surface
 * the worst genuinely-unassigned site if one exists.
 *
 * Why: unassigned sites average ~15 pending cells against hundreds at the
 * worst SA-covered sites, so pure backlog ranking would bury them forever —
 * and "nobody is assigned here" is the one condition an admin can't delegate.
 * When no top-`limit` row is unassigned, the last slot goes to the worst
 * unassigned site instead. No unassigned sites → plain top-`limit`.
 */
export function pickCardItems(ranked: PendingSite[], limit = 3): PendingSite[] {
  const top = ranked.slice(0, limit)
  if (top.some((s) => s.accountable === null)) return top
  const worstUnassigned = ranked.find((s) => s.accountable === null)
  if (!worstUnassigned) return top
  return [...top.slice(0, Math.max(0, limit - 1)), worstUnassigned]
}
