// Server Component panel for the "Deviations" view of a guard's profile.
// Used by:
//   - app/dashboard/employees/[id]/deviations/page.tsx (standalone route,
//     for SAs and direct links from the NonCompliance dashboard etc.)
//   - app/dashboard/admin/human-resources/employees/[id]/page.tsx
//     (in-place tab, no route swap)
//
// The standalone route adds its own breadcrumb / header chrome. This panel
// renders the period filter + the three deviation tables only — the same
// content body in both mount points.

import { createClient } from '@/lib/supabase/server'
import { loadDeviationsForGuard } from '@/lib/deviations/load-for-guard'
import { addDaysPHT } from '@/lib/datetime/pht'
import EmployeeDeviationsClient from './EmployeeDeviationsClient'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { isAdminRole } from '@/lib/roles'
import { canOpenSoundoffInspection } from '@/lib/soundoff/soundoff-inspection-routes'

export default async function DeviationsPanel({
  guardId,
  periodStart,
  periodEnd,
}: {
  guardId: string
  periodStart: string
  periodEnd: string
}) {
  const supabase = await createClient()
  // Read here, not threaded from the two mount points, so a third caller cannot
  // forget it. React-cache()'d: dedupes with the layout's roles fetch. A
  // supervisor who is not also an SA still sees this panel but cannot open the
  // McDonald's / Planet Sports inspection pages it links to (owner decision
  // 2026-10-06), so those rows render as text instead of a link that 404s.
  const roles = await getCurrentUserRoles()
  const deviations = await loadDeviationsForGuard({
    supabase,
    guardId,
    periodStart,
    periodEnd,
    viewerCanOpenInspection: canOpenSoundoffInspection(roles),
    rowScopedStreaks: !isAdminRole(roles),
  })

  return (
    <EmployeeDeviationsClient
      attendance={deviations.attendance}
      uir={deviations.uir}
      inspection={deviations.inspection}
      periodStart={periodStart}
      periodEnd={periodEnd}
      loadError={deviations.loadError}
      today={getRequestTodayPHT()}
    />
  )
}

// Resolve the default period (last 30 days) when the caller didn't supply
// explicit start / end query params. Exported so the standalone route AND
// the admin-profile tab share the exact same default window.
export function defaultDeviationsPeriod(sp: {
  periodStart?: string
  periodEnd?: string
}): { periodStart: string; periodEnd: string } {
  // PHT, like the `today` the client compares against for the active chip.
  const today = getRequestTodayPHT()
  return {
    periodStart: sp.periodStart ?? addDaysPHT(today, -30),
    periodEnd: sp.periodEnd ?? today,
  }
}
