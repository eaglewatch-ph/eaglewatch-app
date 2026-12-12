import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { computeDarReadiness, readinessLabel, type ReadinessPerson } from '@/lib/dar/readiness'
import { getLatestRejected, getOpenProposal } from '@/lib/post-proposals/read'
import { PORTAL_BASE, portalScopeHref } from '@/components/nav/portal-nav-config'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

/** Called only after DailyReportsIndex has checked the selected site's scope. */
export async function PostSetupCard({ det, scope }: { det: string; scope: Record<string, string | undefined> }) {
  const supabase = await createClient()
  const today = getRequestTodayPHT()
  // Count posts without downloading the roster. Match the readiness inputs on
  // the admin detachment page, including current (unrevoked) coverage windows.
  const db = supabase as any
  const [posts, site, supervisors, coverers, proposal] = await Promise.all([
    db.from('detachment_posts').select('id', { count: 'exact', head: true })
      .eq('detachment_id', det).eq('is_active', true),
    db.from('detachments').select('duty_ds_start, duty_ns_start, is_dar_enabled').eq('id', det).single(),
    db.from('detachment_supervisors').select('employees!employee_id(status, user_id, linked_user_ids)').eq('detachment_id', det),
    db.from('dar_supervisor_coverage').select('employees!covering_employee_id(status, user_id, linked_user_ids)')
      .eq('detachment_id', det).is('revoked_at', null).lte('covering_from', today).gte('covering_until', today),
    getOpenProposal(det),
  ])
  if (posts.error || site.error || !site.data || supervisors.error || coverers.error) {
    throw new Error('Could not load post setup status.')
  }
  const people = (rows: { employees: ReadinessPerson | null }[]) => rows.flatMap(r => r.employees ? [r.employees] : [])
  const readiness = computeDarReadiness({
    activePosts: posts.count ?? 0,
    supervisors: people(supervisors.data ?? []),
    coverers: people(coverers.data ?? []),
    hasDutyWindows: site.data.duty_ds_start != null && site.data.duty_ns_start != null,
    hasSubmittedProposal: proposal?.status === 'submitted',
  })
  // Keep the entry discoverable after approval so the supervisor can propose
  // later edits. A historic rejection must not obscure a now-ready live roster.
  const rejected = !proposal && readiness.activePosts === 0 ? await getLatestRejected(det) : null
  const label = proposal?.status === 'submitted' ? 'Awaiting admin approval'
    : proposal ? 'Draft saved'
    : rejected ? 'Rejected — reopen'
    : readiness.state === 'no_posts' ? 'No posts yet — set them up'
    : !site.data.is_dar_enabled ? 'Posts configured — DAR not enabled'
    : readinessLabel(readiness)
  return (
    <Link
      href={portalScopeHref(`${PORTAL_BASE}/daily-reports/post-setup`, scope, { det })}
      className={`flex items-center justify-between gap-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 hover:bg-blue-100 ${TAP_ALWAYS}`}
    >
      <div>
        <p className="text-sm font-medium text-gray-900">Post setup</p>
        <p className="text-xs text-gray-600">{label}</p>
      </div>
      <span className="text-sm font-medium text-blue-700 shrink-0">Open →</span>
    </Link>
  )
}
