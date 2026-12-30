// Maps a supervisor-source notification to a destination inside the supervisors
// portal, or null. Registry-driven: branch on the kind where a precise target
// exists, else fall back to a topic→portal-page map so a new supervisor kind in
// a known topic still links.
import { isUuid } from '@/lib/uuid'

export function supervisorNotificationHref(
  key: string,
  topic: string | null,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload: Record<string, any> | null,
  detachmentId: string | null,
): string | null {
  const p = payload ?? {}
  const workDate = typeof p.work_date === 'string' ? (p.work_date as string) : null

  if (key === 'portal.daily_summary') return '/dashboard/supervisors-portal'
  if (key === 'dar.getting_started') {
    const q = detachmentId ? `?det=${detachmentId}` : ''
    return `/dashboard/supervisors-portal/daily-reports${p.has_posts === false ? '/post-setup' : ''}${q}`
  }

  // DAR family → DC portal for the work_date (needs both detachment + date).
  if (key.startsWith('dar.')) {
    if (detachmentId && workDate) {
      return `/dashboard/supervisors-portal/daily-reports/${workDate}/dar?det=${detachmentId}`
    }
    return '/dashboard/supervisors-portal/daily-reports'
  }

  switch (key) {
    case 'post_proposal_reviewed':
      // Approved → the editor shows the now-live table; rejected → it is the
      // reopen-from-rejected entry point. Same destination either way.
      return detachmentId
        ? `/dashboard/supervisors-portal/daily-reports/post-setup?det=${detachmentId}`
        : '/dashboard/supervisors-portal/daily-reports'
    case 'crosscheck.audit_pending':
    case 'crosscheck.response_recorded':
      return '/dashboard/supervisors-portal/manhour-audits'
    case 'guard.fatigue_digest':
      // Same archetype as accessibility.overdue_digest — a per-detachment
      // status notice with no supervisor-facing detail page. The roster is the
      // reachable equivalent (the digest body already names the guards).
      return detachmentId
        ? `/dashboard/supervisors-portal/roster?det=${detachmentId}`
        : '/dashboard/supervisors-portal/roster'
    case 'training.exam_failed_final':
    case 'training.guard_stuck':
      return '/dashboard/supervisors-portal/training'
    case 'awol_confirmed':
    case 'awol_unverified_flip':
      // No supervisor-facing AWOL detail page; the roster surfaces the guard's
      // status pills (detachment-scoped).
      return detachmentId
        ? `/dashboard/supervisors-portal/roster?det=${detachmentId}`
        : '/dashboard/supervisors-portal/roster'
    case 'accessibility.overdue_digest':
      // Same archetype as the AWOL notices above: a per-detachment compliance
      // status notice with no dedicated supervisor detail page. Land the
      // supervisor on their detachment roster (which lists the named guards).
      // NB: the design named the admin Overdue tab, but a pure supervisor can't
      // open /dashboard/admin/* — the roster is the reachable equivalent.
      return detachmentId
        ? `/dashboard/supervisors-portal/roster?det=${detachmentId}`
        : '/dashboard/supervisors-portal/roster'
    case 'movement_flagged':
      // The Movements & Requests tab has full flagged-movement rows (the roster
      // only shows a static ⚑ pill); pre-filter the Movements table to flagged.
      return detachmentId
        ? `/dashboard/supervisors-portal/movements-requests?det=${detachmentId}&mv_status=flagged`
        : '/dashboard/supervisors-portal/movements-requests?mv_status=flagged'
    case 'beyond_12_initial_overdue_filer':
      // The report still at Initial: its edit page (Complete as Final); a missing or malformed id falls back to the list, never into a URL.
      return isUuid(p.report_id)
        ? '/dashboard/reports/beyond-12-hours/' + p.report_id + '/edit'
        : '/dashboard/reports/beyond-12-hours'
    case 'mcdo_import.contact_changed':
      return '/dashboard/reports/securityassistant/mcdonalds/stores'
    case 'doc201_renewal.decided':
      return '/dashboard/supervisors-portal/expiring-files?tab=pending'
    case 'doc201.hard_copy_due_soon':
    case 'doc201.hard_copy_due':
    case 'doc201.hard_copy_overdue': {
      // The guard's page in the portal (the promise sweep stores employee_id); without it, the expiring-files view.
      const employeeId = typeof p.employee_id === 'string' && p.employee_id ? (p.employee_id as string) : null
      if (employeeId) return `/dashboard/supervisors-portal/guards/${encodeURIComponent(employeeId)}`
      return detachmentId
        ? `/dashboard/supervisors-portal/expiring-files?det=${detachmentId}`
        : '/dashboard/supervisors-portal/expiring-files'
    }
    case 'doc201.licence_expiring':
    case 'doc201.licence_expired':
    case 'doc201.licence_expired_on_duty': {
      // The sweep stores the Licences list link (detachment + window) in the payload; only a local path is trusted.
      const stored = typeof p.href === 'string' && /^\/[^/]/.test(p.href) ? (p.href as string) : null
      if (stored) return stored
      const window = key === 'doc201.licence_expiring' ? '30' : 'expired'
      return `/dashboard/supervisors-portal/expiring-files?tab=licences${detachmentId ? `&det=${detachmentId}` : ''}&window=${window}&pending=0`
    }
    case 'doc201.expired_backlog_digest':
      // Straight to the Expired view for the detachment the digest is about —
      // the whole point of this kind is that reaching that view unprompted is
      // what nobody was doing.
      return detachmentId
        ? `/dashboard/supervisors-portal/expiring-files?det=${detachmentId}&tab=expired`
        : '/dashboard/supervisors-portal/expiring-files?tab=expired'
  }

  // Topic-level fallback (registry-driven net for future kinds).
  switch (topic) {
    case 'DAR & Coverage':
      return '/dashboard/supervisors-portal/daily-reports'
    case 'Onboarding & Training':
      return '/dashboard/supervisors-portal/training'
    case 'Compliance & Discipline':
      return '/dashboard/supervisors-portal/manhour-audits'
    case 'Movements':
      return '/dashboard/supervisors-portal/movements-requests'
  }

  return null
}
