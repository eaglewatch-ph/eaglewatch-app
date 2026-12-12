// app/dashboard/supervisors-portal/expiring-files/licences/SupervisorLicencesView.tsx
//
// The supervisor portal's Licences view (async server component; spec 5.6): the same list the admin Licences tab shows
// (doc201_licence_due_rows, SERVICE ROLE only, so the admin client), narrowed to the caller's roster scope. The authorization is HERE, before
// the admin client exists: requireSupervisorOrAdminPage + resolveRosterScope (the portal pages' own scope: a supervisor gets their assigned
// detachments, an admin only what ?det / ?dets / ?sup / ?view names). The scope ids are the ONLY thing that earns a read, and the list is
// NEVER read with `all: true` from the portal. No scope (a supervisor with no detachment, an admin who picked nothing) is an empty state and
// the function is not called. Covering (DAR-coverage) supervisors are not in that scope by design: they cannot act on the list (spec 9).
// A failed read throws (error boundary), never a silently short list. The "No licence date" window (window=nodate) goes through the same
// scope: the same ids, never all:true, and no scope still means no call (its count badge included).

import Link from 'next/link'
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { canEditSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveRosterScope } from '@/lib/supervisors-portal/scope'
import { withDetachmentCommanders } from '@/lib/doc201/detachment-commanders'
import { loadLicenceRows, loadNoDateCount, parseLicenceListParams } from '@/lib/doc201/licence-list'
import { PORTAL_BASE, PORTAL_SCOPE_KEYS, portalScopeHref } from '@/components/nav/portal-nav-config'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import { TAP_MD } from '@/lib/ui/tap-target'
import LicencesTable from '@/app/dashboard/admin/deployment/expiring-files/licences/LicencesTable'

const EXPIRING_BASE = `${PORTAL_BASE}/expiring-files`

const OTHER_TABS = [
  { key: 'expiring', label: 'Expiring (30 days)', tone: 'text-amber-700' },
  { key: 'expired', label: 'Expired', tone: 'text-red-700' },
  { key: 'renewed', label: 'Newly Renewed', tone: 'text-emerald-700' },
  { key: 'pending', label: 'Pending verification', tone: 'text-blue-700' },
] as const

export default async function SupervisorLicencesView({ sp, today }: { sp: Record<string, string | undefined>; today: string }) {
  const access = await requireSupervisorOrAdminPage()
  const scope = resolveRosterScope(sp, access)
  if (!scope.ok) return <EmptyState title={scope.title} body={scope.body} />

  // Notify now: supervisors, and admins who may EDIT Deployment (the actions re-check; an admin's portal scope is whatever the URL names).
  const canNotify = access.isAdmin ? canEditSection(await getAdminAccess(), 'deployment') : true
  const params = parseLicenceListParams(sp, today)
  const rosterHref = portalScopeHref(`${PORTAL_BASE}/roster`, sp)
  let rows: Awaited<ReturnType<typeof loadLicenceRows>>['rows'] = []
  let total = 0
  let noDateCount: number | null = null
  if (scope.scopeIds.length > 0) {
    const admin = createAdminClient()
    const licenceScope = { all: false, detachmentIds: scope.scopeIds } as const
    ;({ rows, total } = await loadLicenceRows(admin, today, params, licenceScope))
    // A stale ?page= past the end (the list shrank, or a shared link): show the last page, not an empty one.
    if (rows.length === 0 && total > 0) {
      params.page = Math.ceil(total / params.perPage)
      ;({ rows, total } = await loadLicenceRows(admin, today, params, licenceScope))
    }
    rows = await withDetachmentCommanders(admin, rows)
    // Skipped in the no-date window itself (the table labels the option with `total` there); null when unreadable.
    if (!params.noDate) noDateCount = await loadNoDateCount(admin, today, params, licenceScope)
  }

  return (
    <div className="p-4 md:p-6 space-y-4 max-w-6xl mx-auto">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h1 className="text-lg font-semibold text-gray-900">201 Files</h1>
        <Link href={rosterHref} className={`inline-flex items-center text-sm text-blue-700 hover:underline whitespace-nowrap ${TAP_MD}`}>
          ← Roster
        </Link>
      </div>

      {/* The other four views are links back to the grid page (their state lives in that client view); Licences is this page. */}
      <nav aria-label="201 file views" className="flex gap-2 overflow-x-auto pb-0.5">
        {OTHER_TABS.map((t) => (
          <Link
            key={t.key}
            href={portalScopeHref(EXPIRING_BASE, sp, { tab: t.key })}
            className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full border border-gray-300 bg-white text-sm font-medium whitespace-nowrap transition-colors hover:bg-gray-50 ${t.tone} ${TAP_MD}`}
          >
            {t.label}
          </Link>
        ))}
        <span
          aria-current="page"
          className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full border border-indigo-600 bg-indigo-600 text-sm font-medium whitespace-nowrap text-white ${TAP_MD}`}
        >
          Licences
        </span>
      </nav>

      <LicencesTable
        rows={rows}
        total={total}
        today={today}
        params={params}
        downloadBase={`${EXPIRING_BASE}/licences`}
        profileBase={`${PORTAL_BASE}/guards`}
        carryParams={PORTAL_SCOPE_KEYS}
        fileRenewal
        scope="portal"
        canNotify={canNotify}
        noDateCount={noDateCount}
      />
    </div>
  )
}
