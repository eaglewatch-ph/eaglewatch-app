// components/dashboard/launchpad/LaunchpadShell.tsx
// Server Component — initial-data hydration, then hands off to the
// client Launchpad component. Narrows the rich Phase-1 AdminAccess
// object to the structural subset the Launchpad UI expects.
//
// Section F2 + G of V3 Admin Dashboard Phase 2.

import Launchpad from './Launchpad'
import { getLaunchpadCounts } from '@/lib/dashboard/actions/launchpad'
import { getPinnedDetachments } from '@/lib/dashboard/actions/my-sites'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { canSeeSectionLink } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import type { LaunchpadCounts, AdminAccess } from '@/lib/dashboard/launchpad/types'

const EMPTY_COUNTS: LaunchpadCounts = {
  employees: null,
  detachments: null,
  saPayroll: null,
  allowanceReview: null,
  dailyReportsToday: null,
  deviationPendingToday: null,
  darTotalToday: null,
  supervisorsActive: null,
  pendingDmcsThisPeriod: null,
  pendingPostProposals: null,
}

export default async function LaunchpadShell() {
  const [countsResult, accessFull, pinnedSites] = await Promise.all([
    getLaunchpadCounts(),
    getAdminAccess(),
    // getPinnedDetachments() throws on a read failure (so the Cmd-K palette can
    // tell "error" from "no pins"); the Launchpad degrades to an empty panel
    // rather than failing the other Promise.all members.
    getPinnedDetachments().catch(() => []),
  ])

  const initialCounts =
    'ok' in countsResult && countsResult.ok ? countsResult.data : EMPTY_COUNTS

  if (!accessFull) return null

  // Narrow the rich Phase-1 admin-access object to the structural subset
  // the Launchpad UI expects (defined in lib/dashboard/launchpad/types.ts).
  const access: AdminAccess = {
    roles: accessFull.roles ?? [],
    isSuperAdmin: accessFull.isSuperAdmin ?? false,
    classifications: accessFull.classifications ?? [],
    // The same predicate the sidebar uses: a tile shows only when its page would open.
    viewableSections: canSeeSectionLink(accessFull, 'reports-sa') ? ['reports-sa'] : [],
  }

  // Read Launchpad collapse state from dashboard_user_prefs.section_state.
  // We read directly here (rather than going through getOrCreatePrefs) to
  // avoid coupling this server component to Phase 1's SectionKey union —
  // 'launchpad' isn't part of that union but lives in the same jsonb column.
  //
  // Also track `hasPreference`: whether the user has ever explicitly set
  // the launchpad collapse state. The mobile-first default-collapse only
  // kicks in when this is false (so we never override an existing choice).
  const user = await getAuthUser()
  let initialCollapsed = false
  let hasPreference = false
  if (user) {
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: prefs } = await (supabase as any)
      .from('dashboard_user_prefs')
      .select('section_state')
      .eq('user_id', user.id)
      .maybeSingle()
    const launchpadState = prefs?.section_state?.launchpad
    hasPreference = launchpadState === 'collapsed' || launchpadState === 'expanded'
    initialCollapsed = launchpadState === 'collapsed'
  }

  return (
    <Launchpad
      initialCounts={initialCounts}
      access={access}
      initialCollapsed={initialCollapsed}
      hasPreference={hasPreference}
      pinnedSites={pinnedSites}
      initialCountsAt={Math.floor(Date.now() / 1000)}
    />
  )
}
