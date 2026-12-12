// app/dashboard/admin/clients/idof/tabs.ts
//
// IDOF Hub A — the workflow tabs shared by TabStrip (client) and
// (hub)/layout.tsx (server). Kept as plain data (string ids, hrefs, badge
// keys) so it is safe to pass from a Server Component straight into a
// Client Component — see the RSC boundary rule in CLAUDE.md.
import type { NavBadgeCappedKey, NavBadgeCounts, NavBadgeKey } from '@/lib/nav/nav-badges'

export type IdofTabId = 'history' | 'yearly' | 'posts-vs-idof' | 'sheet-vs-idof' | 'post-proposals' | 'augmentation' | 'accounting' | 'shift-changes'

export type IdofTab = {
  id: IdofTabId
  label: string
  href: string
  /** Which admin-rbac section key gates this tab's own route. */
  section: 'clients' | 'reports-admin'
  /** Renders a thin separator before this tab — marks the start of a new
   *  workflow group (mirrors the sidebar's own section dividers). */
  groupStart?: boolean
  /** Sidebar nav-badge source to mirror on the tab itself, so the same
   *  "something needs your attention" signal shows up whichever way the
   *  admin got here. Keys are verified against lib/nav/nav-badges.ts —
   *  both already exist there. */
  /** Accessible noun for the pill ("N <noun>"); defaults to "pending". */
  badgeNoun?: string
  /** Where the count pill itself goes when clicked (it renders beside the tab link, not inside it). Omit for a plain, non-link pill. */
  badgeHref?: string
  /** A 0/1 flag key: when 1 the pill's number is a lower bound and reads "N+" (same as the sidebar's badgeCappedSource). */
  badgeCappedSource?: NavBadgeCappedKey
  badge?: Extract<NavBadgeKey, 'pendingPostProposals' | 'pendingDailyReports' | 'idofWaitingOnAccounting' | 'shiftChangesToReview'>
}

const BASE = '/dashboard/admin/clients/idof'

/** Ordered by the workflow, not alphabetically: read the ledger (History Log, then its Waiting on Accounting
 *  slice - the same ledger filtered to lines sent to Accounting 7+ days ago and not yet acknowledged), check the
 *  year, then the two things that change it (what's posted vs what IDOF says should be, and the requests that
 *  would change IDOF), then the temporary augmentation overlay, then the SA shift-time change review
 *  queue (its own group). `groupStart` marks where a new group begins (posts-vs-idof/post-proposals as one
 *  "keep them honest" group). */
export const IDOF_TABS: IdofTab[] = [
  { id: 'history', label: 'History Log', href: BASE, section: 'clients' },
  { id: 'accounting', label: 'Waiting on Accounting', href: `${BASE}/waiting-on-accounting`, section: 'clients', badge: 'idofWaitingOnAccounting', badgeNoun: 'waiting on Accounting', badgeHref: `${BASE}/waiting-on-accounting` },
  { id: 'yearly', label: 'Yearly Summary', href: `${BASE}/yearly`, section: 'clients' },
  { id: 'posts-vs-idof', label: 'Posts vs IDOF', href: `${BASE}/posts-vs-idof`, section: 'clients', groupStart: true },
  { id: 'sheet-vs-idof', label: 'Sheet vs IDOF', href: `${BASE}/sheet-vs-idof`, section: 'clients' },
  { id: 'post-proposals', label: 'Post Proposals', href: `${BASE}/post-proposals`, section: 'clients', groupStart: true, badge: 'pendingPostProposals' },
  { id: 'augmentation', label: 'Augmentation', href: `${BASE}/augmentation`, section: 'reports-admin', badge: 'pendingDailyReports' },
  { id: 'shift-changes', label: 'Shift-Time Changes', href: `${BASE}/shift-changes`, section: 'clients', groupStart: true, badge: 'shiftChangesToReview', badgeCappedSource: 'shiftChangesToReviewCapped', badgeNoun: 'to review' },
]

/** The count text a tab shows after its label where there is no room for a pill (the phone dropdown): "" for none,
 *  "(6)", "(40+)" for a capped scan, "(99+)" past 99, "(?)" when the read failed. Same rules as NavBadge. */
export function tabCountSuffix(tab: IdofTab, counts: NavBadgeCounts | null): string {
  if (!tab.badge || !counts) return ''
  if (counts.unknown?.includes(tab.badge)) return ' (?)'
  const n = counts[tab.badge] ?? 0
  if (!n) return ''
  const capped = !!tab.badgeCappedSource && (counts[tab.badgeCappedSource] ?? 0) > 0
  return ` (${n > 99 ? '99+' : capped ? `${n}+` : n})`
}

/** Hides a tab whose section the current admin cannot view (mirrors the
 *  sidebar's own gating — a classification restriction on 'reports-admin'
 *  hides Augmentation without hiding the rest of the hub). */
export function visibleTabs(can: Record<'clients' | 'reports-admin', boolean>): IdofTab[] {
  return IDOF_TABS.filter((t) => can[t.section])
}

/** Which tab a pathname belongs to — 'history' is the fallback (it owns the
 *  hub's own base path AND anything unrecognised under it, mirroring the old
 *  parseIdofTab's default). Every other tab matches its own href or a
 *  subpath of it (e.g. `/post-proposals/guide`-style `?tab=guide` still
 *  reads as the post-proposals tab; `/augmentation/<id>` — the detail page
 *  outside the hub — is never passed here, but would still resolve sanely). */
export function tabForPath(pathname: string): IdofTabId {
  // Longest href wins, so a future tab nested under another tab's path
  // resolves to the deeper tab regardless of IDOF_TABS order.
  const hit = IDOF_TABS.filter((t) => t.id !== 'history')
    .filter((t) => pathname === t.href || pathname.startsWith(`${t.href}/`))
    .sort((a, b) => b.href.length - a.href.length)[0]
  return hit?.id ?? 'history'
}

/**
 * Rebuilds a query string from `params` (the shape App Router hands a page's
 * `searchParams`), dropping the keys in `omit` and preserving every other
 * key — including a repeated key's multiple values. Used by the ledger page
 * to redirect a legacy `?tab=` link at the new pathname-based tabs without
 * losing any other filter the URL was carrying.
 *
 * Returns '' (not '?') when nothing is left, and includes the leading '?'
 * otherwise — callers can always just append the result to a path.
 */
export function qs(params: Record<string, string | string[] | undefined>, omit: string[] = []): string {
  const sp = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (omit.includes(key) || value === undefined) continue
    if (Array.isArray(value)) {
      for (const v of value) sp.append(key, v)
    } else {
      sp.append(key, value)
    }
  }
  const s = sp.toString()
  return s ? `?${s}` : ''
}
