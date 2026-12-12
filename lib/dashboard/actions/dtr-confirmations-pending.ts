// lib/dashboard/actions/dtr-confirmations-pending.ts
'use server'
import { requireAdmin } from '@/lib/auth'
import { loadDtrPendingSites } from '@/lib/dashboard/dtr-pending-sites'
import { pickCardItems } from '@/lib/dashboard/dtr-confirmations-pending-pure'
import type { CardData } from '@/lib/dashboard/types'

// "DTR confirmations pending" — the same `confirmed_at IS NULL` signal as H8
// (DMC Cells Pending), framed as "whose paperwork is blocking payroll close".
//
// The literal "supervisor confirmed" column does not exist on `dtr_entries` —
// confirmation is SA-driven via `lib/dtr-actions.ts:confirmCells`. The
// operational meaning here is: "this detachment has unconfirmed DTR cells, so
// its payroll period cannot close yet."
//
// GRAIN: DETACHMENT, not supervisor.
// ─────────────────────────────────────────────────────────────────────────
// This card used to count SUPERVISORS, which was wrong twice over: it
// double-counted (a site's whole backlog attributed to each of its
// supervisors), and it was blind to sites with no assignment — on 2026-08-12,
// 171 of 178 pending sites (96% of cells) were invisible behind 22 names.
// Counting detachments fixes both. Full history in git; the accountable-party
// precedence (command → SA → nobody, and why it is deliberately NOT a widened
// ON_SITE_COMMAND_POSITIONS) is documented in lib/detachment/accountable.ts.
//
// Data path: the `dtr_pending_sites` RPC pre-counts one row per site in SQL
// (previously ~6,000 raw rows paged through PostgREST in 7 round-trips); the
// shared loader attaches accountable parties. Same loader powers the drill
// page this card links to.
//
// The remaining truly-unassigned sites are few and small (12 sites, ~185
// cells on 2026-08-12), so backlog ranking would bury them — `pickCardItems`
// reserves the last visible slot for the worst of them. The hero number and
// the severity thresholds track the BACKLOG (can payroll close?), not the
// assignment gap, which is a separate data chore.
//
// Window: last 30 PHT days, same as H8 — older rows fall outside any open
// payroll period.
// ─────────────────────────────────────────────────────────────────────────

const DRILL_HREF = '/dashboard/admin/audit-log/dtr-confirmations/pending'

export async function getDtrConfirmationsPendingData(): Promise<CardData> {
  await requireAdmin()
  const { sites } = await loadDtrPendingSites()

  const total = sites.length
  const severity: CardData['severity'] =
    total >= 25 ? 'danger' :
    total >= 10 ? 'warn'   : 'ok'

  const items = pickCardItems(sites).map(s => ({
    id: s.detachmentId,
    name: s.name,
    subText: s.accountable
      ? `${s.accountable} · ${s.accountablePosition}`
      : 'No supervisor assigned',
    rightLabel: `${s.pendingCells} ${s.pendingCells === 1 ? 'cell' : 'cells'}`,
    rightSeverity: (s.pendingCells >= 20 ? 'danger' : s.pendingCells >= 10 ? 'warn' : 'ok') as CardData['severity'],
    // Land on the drill row (searchable by name), NOT the DMC deep link —
    // DMC sits behind the `manhour-dmc` classification and would bounce a
    // supervisor-classification admin. The drill row offers the DMC link.
    href: `${DRILL_HREF}?q=${encodeURIComponent(s.name)}`,
  }))

  return {
    heroNum: total,
    severity,
    items,
    asOfMs: Date.now(),
    viewAllHref: DRILL_HREF,
    emptyMessage: 'Every detachment is caught up on DTR confirmations.',
  }
}
