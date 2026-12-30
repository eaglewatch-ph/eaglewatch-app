import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { redirect } from 'next/navigation'
import { findEmployeeIdForUser, getAuthUser } from '@/lib/auth'
import IncidentDashboard from '@/components/reports/IncidentDashboard'
import type { IncidentRow } from '@/components/reports/IncidentTable'
import DraftResumePill from '@/components/forms/DraftResumePill'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { hasSuperAdminRole, isAdminRole, activeRolesOf } from '@/lib/roles'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { ALWAYS_NOTIFY_EMAIL, parseEmailList, normalizeRecipientPrefs } from '@/lib/reports/incident-recipients'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { getAssignableUsers } from './assign-actions'
import CriticalIncidentTabBar from '@/components/nav/CriticalIncidentTabBar'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { reviewHint } from '@/lib/ai-grammar/review-hint'
import { requireSectionViewPage, requireSectionEdit } from '@/lib/admin-rbac/require'
import { canFileCi } from '@/lib/critical-incidents/filing-role'

/**
 * Upper bound on how many incidents this page will load.
 *
 * The whole dashboard — search, five filters, the three status sections, the
 * stat cards, the trend chart, CSV export and now the column sorting — runs
 * over ONE in-memory array, so the read has to be bounded by something. 2000 is
 * roughly eight years of headroom at the mid-2026 filing rate (~20/month, 90
 * live rows total), and 2000 rows of this shape is a comfortable payload.
 *
 * ⚠️ It is NOT expressible as `.limit(2000)`: this project enforces a
 * server-side PostgREST `max-rows` ceiling of 1000 that `.limit()` cannot
 * exceed, and the surplus rows vanish with no error. `fetchAllRows` pages
 * around it, and its default `tiebreak: 'id'` keeps the OFFSET paging stable —
 * `incident_date` alone is not unique, and ties on a non-unique sort make pages
 * overlap (rows returned twice, others never) while the count still looks right.
 */
const INCIDENT_LIST_MAX_ROWS = 2000


/**
 * The incident list with its own gates, shared by the SA page and the supervisors portal's copy, so neither can show
 * more than the other. `incidentsHref` is where the "Incidents" sub-tab points; `sheetParam` is the quick-look
 * sheet's URL key (the portal cannot use `view`: that is its "see it as they do" scope).
 */
export default async function CriticalIncidentList({ incidentsHref, sheetParam, note }: {
  incidentsHref?: string
  sheetParam?: string
  note?: string
} = {}) {
  await requireSectionViewPage('reports-sa')
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  const roles = activeRolesOf(profile)
  const isElevated = isAdminRole(roles) || roles.includes('supervisor')
  const isAdmin = isAdminRole(activeRolesOf(profile))
  const isSuperAdmin = hasSuperAdminRole(activeRolesOf(profile))
  const isSa = roles.includes('sa')
  const isSupervisor = roles.includes('supervisor')
  // "+ New Report" and the draft pill only for people whose submit would succeed
  // (gateCiFiling: SA/admin role + reports-sa edit).
  const canFile = canFileCi(roles) && (await requireSectionEdit('reports-sa')).ok
  // Route gate: sa/admin(-variant)/supervisor only — a case can be shared at
  // the widest tier (admins_sa_supervisors), so a supervisor must be able to
  // reach this page; anyone else (a guard) is bounced to their own dashboard
  // rather than seeing a correctly-scoped-but-empty list (D15b).
  if (!isElevated && !isSa) redirect('/dashboard')

  // The row-level SELECT policy on sa_critical_incidents scopes what actually
  // comes back: an admin sees every row, everyone else sees only incidents
  // they filed, own, or an admin has shared with all staff. The SA filter
  // still defaults a Security Assistant to their own submissions
  // (admins/supervisors default to All SA) — we need the viewer's employee id
  // to seed that default + label the chip.
  const currentSaId = await findEmployeeIdForUser(supabase, user.id)

  const [records, { count: totalCount }, { data: selfEmp }, { data: notif }, { data: opsSetting }, assignableUsers] = await Promise.all([
    fetchAllRows<IncidentRow>(
      () => supabase
        .from('sa_critical_incidents')
        .select('id, incident_ref, status, risk_category, incident_type, incident_date, created_at, review_status, is_resolved, resolved_at, sa_id, submitted_by, detachment_id, detachments(name, client_id), security_assistants:employees(full_name), assigned_to, owner:profiles!assigned_to(full_name)')
        .is('deleted_at', null)
        .order('incident_date', { ascending: false }),
      1000,
      { maxRows: INCIDENT_LIST_MAX_ROWS },
    ),
    // True total, so the page can state the real figure instead of implying the
    // loaded window IS the full history. `head: true` fetches no rows.
    supabase
      .from('sa_critical_incidents')
      .select('id', { count: 'exact', head: true })
      .is('deleted_at', null),
    currentSaId
      ? supabase.from('employees').select('full_name').eq('id', currentSaId).maybeSingle<{ full_name: string }>()
      : Promise.resolve({ data: null }),
    // Saved recipient list — prefills the batch "Reviewed & Send Email" dialog
    // (same store the single-incident review flow uses). Admins only need it.
    isAdmin
      ? supabase.from('notification_settings').select('emails, cc_emails, bcc_emails, recipient_prefs').eq('type', 'critical_incident').maybeSingle<{ emails: string; cc_emails: string; bcc_emails: string; recipient_prefs: unknown }>()
      : Promise.resolve({ data: null }),
    // Configured standing ops mailbox(es) — names the actual address in the
    // batch email dialog's "always added to To" hint. Absent key → default;
    // explicitly-blank value → [] (disabled). Mirrors configuredAlwaysToEmails.
    isAdmin
      ? supabase.from('app_settings').select('value').eq('key', 'critical_incident_always_emails').maybeSingle<{ value: string | null }>()
      : Promise.resolve({ data: null }),
    getAssignableUsers(),
  ])

  const opsRaw = (opsSetting as { value?: string | null } | null)?.value
  const opsMailbox = !isAdmin
    ? []
    : opsRaw === undefined || opsRaw === null
      ? [ALWAYS_NOTIFY_EMAIL]
      : parseEmailList(opsRaw)

  // "Link live" chips — one batched read over the visible CI ids.
  // ci_share_tokens is admin-RLS-only, so read via the service-role admin client;
  // scoped to ids the records query already returned to this user (no leak).
  // selectInChunks is MANDATORY — never 100+ ids in a single .in() filter.
  const visibleCiIds = Array.from(new Set(records.map((r: { id: string }) => r.id)))
  let liveShareIds: string[] = []
  if (visibleCiIds.length > 0) {
    const adminSb = createAdminClient()
    const nowIso = new Date(getRequestNow()).toISOString()
    const liveTok = await selectInChunks<{ critical_incident_id: string }>(visibleCiIds, (chunk) =>
      (adminSb as any)
        .from('ci_share_tokens')
        .select('critical_incident_id')
        .in('critical_incident_id', chunk)
        .is('revoked_at', null)
        .gt('expires_at', nowIso),
    )
    liveShareIds = Array.from(new Set(liveTok.map((t) => t.critical_incident_id)))
  }

  // Whether the queue side sheet should look up the AI pending count for its
  // send-email nudge: admins only, ci_review switch admits them and the
  // reports-sa edit axis passes. A hint (the counts action keeps its own gate);
  // fails closed, never redirects, so the list renders for everyone.
  const aiNudgeHint = isAdmin && (await reviewHint('ci_review'))

  return (
    <>
      <CriticalIncidentTabBar incidentsHref={incidentsHref} isAdmin={isAdmin} canSeeStats={isSa || isAdmin || isSupervisor} />
      <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>

      {/* Header */}
      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-xl font-bold text-gray-900">Critical Incident Reports</h1>
          <p className="text-sm text-gray-500 mt-0.5">{isAdmin ? 'All submissions.' : 'Showing incidents you filed or own, incidents at your detachments, plus any case shared with all staff.'}</p>
          {note && <p className="text-sm text-muted-foreground mt-0.5">{note}</p>}
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          {canFile && (
            <Link href="/dashboard/reports/securityassistant/critical-incident/new"
              className={`bg-red-600 text-white rounded-lg px-4 py-2 text-sm font-medium hover:bg-red-700 transition-colors inline-flex items-center ${TAP_ALWAYS}`}>
              + New Report
            </Link>
          )}
        </div>
      </div>

      {canFile && (
        <DraftResumePill formId="sa-critical-incident" userId={user.id} resumeHref="/dashboard/reports/securityassistant/critical-incident/new" />
      )}

      <IncidentDashboard
        sheetParam={sheetParam}
        allRecords={records}
        totalIncidentCount={totalCount ?? records.length}
        isElevated={isElevated}
        isAdmin={isAdmin}
        isSa={isSa}
        isSuperAdmin={isSuperAdmin}
        currentSaId={currentSaId}
        currentSaName={selfEmp?.full_name ?? null}
        userId={user.id}
        notificationEmails={notif?.emails ?? ''}
        notificationCc={notif?.cc_emails ?? ''}
        notificationBcc={notif?.bcc_emails ?? ''}
        recipientPrefs={normalizeRecipientPrefs(notif?.recipient_prefs)}
        liveShareIds={liveShareIds}
        opsMailbox={opsMailbox}
        assignableUsers={assignableUsers}
        today={getRequestTodayPHT()}
        nowMs={getRequestNow()}
        aiNudgeHint={aiNudgeHint}
      />

      </div>
    </>
  )
}
