// lib/nav/nav-badges.ts
//
// Every sidebar badge count, resolved in ONE parallel wave.
//
// These used to be five separate serial stages inside Sidebar's render
// (pending_users_count → unread inbox → nav_counts() → a Promise.all of six →
// countTrashedRows), which meant the shared dashboard shell spent five
// sequential round trips on numbers that decorate the nav rather than build
// it. The nav structure never needed them, so they now resolve behind a
// Suspense boundary while the sidebar itself streams out immediately.
//
// Nothing here throws: each source already fails safe (see extra-counts /
// nav-counts), and the two inline reads below match that contract. A badge
// that can't be read shows no pill, exactly as it did before, except the ones
// whose lost read is reported as UNKNOWN (`unknown: [...]`, a "?" pill):
// pendingSaPayroll, idofWaitingOnAccounting, shiftChangesToReview,
// pendingDailyReports and pendingPostProposals (and the IDOF hub sum they feed).
//
// SECTION GATE (#2637): these counts reach the browser, so an admin never receives (nor does the server even query) a
// count whose nav link / hub tab they cannot see. `canSeeBadge` is the sidebar's own link visibility
// (visibleBadgeSources in lib/nav/visibility.ts, fed by the layout), so the badge gate cannot drift from the link gate;
// the two hub-tab-only counts (pendingDailyReports, pendingPostProposals) follow canViewReportsAdmin / canViewClients.
// A hidden count is 0 and its read never runs, so it can never land in `unknown` either.

import { createClient } from '@/lib/supabase/server'
import { readNavCounts } from './nav-counts'
import { readPendingUsersCount } from './nav-count'
import {
  countOpenNcTags,
  countNewWebsiteLeads,
  countPendingDailyReports,
  countPendingSaPayroll,
  countTrashedRows,
  countOverdueAccessibility,
  countPendingPostProposals,
  countShiftChangesToReviewBadge,
} from './extra-counts'
import { countLikelySoundoffDuplicates } from '@/lib/soundoff/duplicates'
import { countIdofWaitingOnAccounting } from '@/lib/idof/waiting-on-accounting-count'

export type NavBadgeKey =
  | 'pendingUsers'
  | 'unreadInbox'
  | 'pendingMovements'
  | 'pendingRequests'
  | 'openNcTags'
  | 'newWebsiteLeads'
  | 'pendingDailyReports'
  | 'pendingSaPayroll'
  | 'overdueAccessibility'
  | 'trashed'
  | 'pendingPostProposals'
  /** Sound-off Duplicates pairs under 6h apart (super admins only; the
   *  Report Tools item and its Sound-off Duplicates tab). */
  | 'likelySoundoffDuplicates'
  /** pendingDailyReports + pendingPostProposals + shiftChangesToReview — the IDOF hub's one sidebar
   *  entry (its tabs show the counts separately). Reads as "N+" when the shift scan was capped (shiftChangesToReviewCapped). */
  | 'pendingIdofHub'
  /** Unreviewed SA shift-time changes, last 30 days (the IDOF hub's Shift-Time Changes tab pill, and part of the pendingIdofHub sum). */
  | 'shiftChangesToReview'
  /** 1 when that scan hit its cap, so the pill shows "N+" (a lower bound); 0 otherwise. Read with `badgeCappedSource`. */
  | 'shiftChangesToReviewCapped'
  /** 1 when pendingIdofHub includes a capped (lower-bound) constituent, so the sidebar sum reads "N+"; 0 otherwise. */
  | 'pendingIdofHubCapped'
  /** IDOF lines sent to Accounting 7+ days ago and not yet acknowledged (the IDOF hub's Waiting on Accounting tab pill only;
   *  no sidebar row, and NOT part of pendingIdofHub). */
  | 'idofWaitingOnAccounting'

/** The 0/1 "count is a lower bound" flags. Only valid as a `badgeCappedSource`, never as a pill's number source. */
export type NavBadgeCappedKey = Extract<NavBadgeKey, 'shiftChangesToReviewCapped' | 'pendingIdofHubCapped'>
/** Keys that carry a real pill number (everything except the 0/1 capped flags). */
export type NavBadgeCountKey = Exclude<NavBadgeKey, NavBadgeCappedKey>

/** `unknown` lists badges whose count could not be read: the pill renders "?" (title "Couldn't check"), never a hidden
 *  zero. Optional so a producer with nothing unknown (and every older test fixture) stays valid. Plain data across RSC. */
export type NavBadgeCounts = Record<NavBadgeKey, number> & { unknown?: NavBadgeKey[] }

const ZERO: Record<NavBadgeKey, number> = {
  pendingUsers: 0,
  unreadInbox: 0,
  pendingMovements: 0,
  pendingRequests: 0,
  openNcTags: 0,
  newWebsiteLeads: 0,
  pendingDailyReports: 0,
  pendingSaPayroll: 0,
  overdueAccessibility: 0,
  trashed: 0,
  pendingPostProposals: 0,
  likelySoundoffDuplicates: 0,
  pendingIdofHub: 0,
  pendingIdofHubCapped: 0,
  shiftChangesToReview: 0,
  shiftChangesToReviewCapped: 0,
  idofWaitingOnAccounting: 0,
}

/** Non-admin profiles with no linked employee row (readPendingUsersCount, tolerant:
 *  an error reads as 0).
 *
 *  `isAdmin` (here: an admin who also sees the Manage Users link) is a REQUIRED parameter, not a convenience: this runs on the
 *  service-role client (the RPC lost its `authenticated` grant), so there is no
 *  RLS backstop left underneath it. The only caller already branches on
 *  `isAdmin`, but a bare `countPendingUsers()` would have leaked the signup
 *  backlog to any signed-in guard the moment someone added a second caller.
 *  Taking the flag as an argument makes the compiler ask the question. */
async function countPendingUsers(isAdmin: boolean): Promise<number> {
  if (!isAdmin) return 0
  return readPendingUsersCount()
}

/** Unread personal inbox. HEAD + count='exact' pulls the integer without
 *  shipping rows; RLS limits it to the recipient's own notifications. */
async function countUnreadInbox(userId: string): Promise<number> {
  try {
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { count, error } = await (supabase as any)
      .from('notifications')
      .select('*', { count: 'exact', head: true })
      .eq('recipient_id', userId)
      .is('read_at', null)
    if (error) console.error('[nav-badges] unread inbox count failed', { error })
    return typeof count === 'number' ? count : 0
  } catch {
    return 0
  }
}

/**
 * Resolve every nav badge for the current viewer.
 *
 * Call this WITHOUT awaiting and hand the promise to <NavBadgeProvider> — the
 * whole point is that the sidebar's HTML does not wait on it.
 *
 * Gating mirrors what the nav actually renders: the admin block only exists
 * for admins and the Trash item and the duplicates count only for super admins, so a guard's sidebar
 * costs exactly one query (their own inbox) instead of eleven.
 */
export async function loadNavBadges({
  userId,
  isAdmin,
  isSuperAdmin,
  canViewClients = true,
  canViewReportsAdmin = true,
  canSeeBadge,
}: {
  userId: string
  isAdmin: boolean
  isSuperAdmin: boolean
  /** Can this admin view the 'clients' section (where Shift-Time Changes lives)? The layout passes it from the cached
   *  getAdminAccess() it already reads, so an admin the sidebar hides the link from does not pay for the count. */
  canViewClients?: boolean
  /** Can this admin view 'reports-admin' (the Augmentation tab)? Decides whether its count joins the IDOF hub sum. */
  canViewReportsAdmin?: boolean
  /** Does this admin see a nav link that shows this badge? The layout passes `visibleBadgeSources(navViewer).has`; a
   *  badge it denies is 0 and its query is never made. REQUIRED (no default-open), like countPendingUsers's isAdmin:
   *  a caller that forgets the section gate fails to compile instead of leaking every count. */
  canSeeBadge: (key: NavBadgeKey) => boolean
}): Promise<NavBadgeCounts> {
  const see = (key: NavBadgeKey) => isAdmin && canSeeBadge(key)
  // readNavCounts() answers pendingMovements + pendingRequests in one RPC: skip it when neither is visible.
  const seeMovements = see('pendingMovements')
  const seeRequests = see('pendingRequests')
  const [
    unreadInbox,
    pendingUsers,
    navCounts,
    openNcTags,
    newWebsiteLeads,
    pendingDailyReports,
    pendingSaPayroll,
    overdueAccessibility,
    trashed,
    pendingPostProposals,
    likelySoundoffDuplicates,
    shiftChanges,
    idofWaiting,
  ] = await Promise.all([
    countUnreadInbox(userId),
    countPendingUsers(see('pendingUsers')),
    seeMovements || seeRequests ? readNavCounts() : null,
    see('openNcTags') ? countOpenNcTags() : 0,
    see('newWebsiteLeads') ? countNewWebsiteLeads() : 0,
    isAdmin && canViewReportsAdmin ? countPendingDailyReports() : 0,
    see('pendingSaPayroll') ? countPendingSaPayroll() : 0,
    see('overdueAccessibility') ? countOverdueAccessibility() : 0,
    isSuperAdmin ? countTrashedRows() : 0,
    isAdmin && canViewClients ? countPendingPostProposals() : 0,
    isSuperAdmin ? countLikelySoundoffDuplicates() : 0,
    isAdmin && canViewClients ? countShiftChangesToReviewBadge() : { count: 0, capped: false, failed: false },
    isAdmin && canViewClients ? countIdofWaitingOnAccounting() : 0,
  ])

  const unknown: NavBadgeKey[] = []
  if (pendingSaPayroll === null) unknown.push('pendingSaPayroll')
  if (idofWaiting === null) unknown.push('idofWaitingOnAccounting')
  if (shiftChanges.failed) unknown.push('shiftChangesToReview')
  if (pendingDailyReports === null) unknown.push('pendingDailyReports')
  if (pendingPostProposals === null) unknown.push('pendingPostProposals')
  // The IDOF hub's one sidebar number = the counts of the tabs this viewer can actually open (Augmentation is
  // reports-admin; Post Proposals and Shift-Time Changes are clients). A lower-bound constituent makes the sum a lower
  // bound ("N+"); a constituent whose read failed makes the sum UNKNOWN ("?"), never a quietly smaller number.
  const hubReports = canViewReportsAdmin ? pendingDailyReports ?? 0 : 0
  const hubClients = canViewClients ? (pendingPostProposals ?? 0) + shiftChanges.count : 0
  const hubCapped = canViewClients && shiftChanges.capped
  // Only a constituent the viewer can see taints the sum (a hidden tab's failed read is not their problem); once.
  if (
    (canViewReportsAdmin && pendingDailyReports === null) ||
    (canViewClients && (pendingPostProposals === null || shiftChanges.failed))
  ) unknown.push('pendingIdofHub')

  return {
    ...ZERO,
    ...(unknown.length ? { unknown } : {}),
    unreadInbox,
    pendingUsers,
    pendingMovements: seeMovements ? navCounts?.pendingMovements ?? 0 : 0,
    pendingRequests: seeRequests ? navCounts?.pendingRequests ?? 0 : 0,
    openNcTags,
    newWebsiteLeads,
    pendingDailyReports: pendingDailyReports ?? 0,
    pendingSaPayroll: pendingSaPayroll ?? 0,
    overdueAccessibility,
    trashed,
    pendingPostProposals: pendingPostProposals ?? 0,
    likelySoundoffDuplicates,
    pendingIdofHub: hubReports + hubClients,
    pendingIdofHubCapped: hubCapped ? 1 : 0,
    shiftChangesToReview: shiftChanges.count,
    shiftChangesToReviewCapped: shiftChanges.capped ? 1 : 0,
    idofWaitingOnAccounting: idofWaiting ?? 0,
  }
}
