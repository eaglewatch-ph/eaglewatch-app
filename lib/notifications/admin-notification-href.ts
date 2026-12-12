import { MISSING_CLIENT_IDS_HREF } from '@/lib/detachments/data-completeness-digest'
import { UUID_RE } from '@/lib/uuid'
import { OFFSCREEN_CARD_HREF } from '@/lib/doc201/license-offscreen'

// Maps an admin notification to an in-app destination, or null if it has none.
//
// Resolution order (registry-driven where possible):
//   1. A payload-carried deep link (DAR notifications snapshot a detachment+date
//      URL at fire time — most precise; honored first). Note: some stored URLs
//      use the pre-relocation `/deployment/dar` path, which 308-redirects to
//      `/manhour/dar` — acceptable.
//   2. A kind-specific route for kinds without a payload URL.
//   3. A topic-level fallback so a NEW kind seeded under a known topic still
//      links somewhere sensible without a code change.
export function adminNotificationHref(
  key: string,
  topic: string | null,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload: Record<string, any> | null,
): string | null {
  const p = payload ?? {}

  // 1. Payload-carried deep links (DAR family). Most specific wins.
  if (key === 'dar.idof_review_requested' && typeof p.idof_url === 'string') return p.idof_url
  if (typeof p.dar_url === 'string') return p.dar_url
  if (typeof p.posts_url === 'string') return p.posts_url
  if (typeof p.idof_url === 'string') return p.idof_url

  // 2. Kind-specific routes.
  switch (key) {
    case 'dar.claim_clash':
      return '/dashboard/admin/manhour/dar'   // the "Guards on two reports" section of the DAR dashboard
    case 'detachment.data_completeness_digest':
      // A digest whose only news is companies without a Client ID opens the Companies "No Client ID" view; with gap
      // sites it keeps its usual target below.
      if (Number(p.count) === 0 && Number(p.missing_client_ids) > 0) return MISSING_CLIENT_IDS_HREF
      break
    case 'account_link_pending':
      // Two logins can submit the same name + guard code, so the notice names the exact login: Manage Users shows that row (a non-UUID is
      // never put in a URL).
      return typeof p.profile_id === 'string' && UUID_RE.test(p.profile_id)
        ? `/dashboard/admin/users?login=${p.profile_id}#unlinked-accounts`
        : '/dashboard/admin/users#unlinked-accounts'
    case 'awol.candidate_surfaced':
      return '/dashboard/admin/deployment/awol-notices'
    case 'awol.batch_ready':
    case 'awol.batch_approved':
    case 'awol.batch_reminder':
      return '/dashboard/admin/deployment/awol-notices/batch'
    case 'awol.guard_permanent':
      return '/dashboard/admin/deployment/awol-notices/resolved'
    case 'allowance_tier_crossed':
      return '/dashboard/admin/human-resources/supervisors?view=allowance'
    case 'guard.fatigue_alert':
      // Topic 'Deployment' has no topic-level fallback below, so this needs an
      // explicit case or the card is unclickable.
      return '/dashboard/admin/anomalies/guard-fatigue'
    case 'arrival.escalate_ias':
    case 'manhour.single_post_escalate_ias':
      return '/dashboard/admin/discipline-cases'
    case 'website.new_inquiry':
      return `/dashboard/admin/website-leads?tab=inquiries&row=${p.resource_id ?? ''}`
    case 'website.new_application':
      return `/dashboard/admin/website-leads?tab=applications&row=${p.resource_id ?? ''}`
    case 'manhour.idof_hours_drift_digest':
      return '/dashboard/admin/anomalies/idof-hours-drift'
    case 'deployment.onduty_missing_guard_code_digest':
      return '/dashboard/admin/anomalies/onduty-missing-guard-code'
    case 'deployment.loan_return_check': {
      // The nightly auto-return closed a due loan without moving the guard (PR 4b C). Topic 'Deployment' has no fallback, so this needs
      // an explicit case. Opens Borrowed Guards on the Returned filter, searched by the guard code the notice carries.
      const code = typeof p.guard_code === 'string' ? p.guard_code.trim() : ''
      return `/dashboard/admin/deployment/guard-movement/borrowed?filter=returned${code ? `&q=${encodeURIComponent(code)}` : ''}`
    }
    case 'deployment.loan_return_errors':
      // The nightly auto-return skipped guards after errors (#1923). Topic 'System' has no fallback; Cron Health is where a stuck job is looked at.
      return '/dashboard/admin/cron-health'
    case 'ddo.overdue_digest':
      return '/dashboard/admin/materials/duty-detail-order'
    case 'guard_request.transfer_stuck':
      // An approved transfer the nightly run could not apply on 7 nights (admin registry kind, topic 'Deployment' has no route for it):
      // open the request itself. A non-UUID is never put in a URL.
      return typeof p.request_id === 'string' && UUID_RE.test(p.request_id)
        ? `/dashboard/admin/deployment/guard-request/${p.request_id}`
        : '/dashboard/admin/deployment/guard-request'
    case 'post_proposal_filed':
      // Topic 'DAR & Coverage' would otherwise fall through to the DAR
      // dashboard, which is not where the proposal is reviewed. Deep-link the
      // review queue to the detachment so the row is already on screen.
      return typeof p.detachment_id === 'string'
        ? `/dashboard/admin/clients/idof/post-proposals?det=${p.detachment_id}`
        : '/dashboard/admin/clients/idof/post-proposals'
    case 'beyond_12_filed':
    case 'beyond_12_finalized':
    case 'beyond_12_updated':
    case 'beyond_12_reopened':
    case 'beyond_12_initial_overdue':
      // Topic 'DAR & Coverage' would fall through to the DAR dashboard; the report itself is what the department opens (a non-UUID is never put in a URL).
      return typeof p.report_id === 'string' && UUID_RE.test(p.report_id)
        ? `/dashboard/reports/beyond-12-hours/${p.report_id}`
        : '/dashboard/reports/beyond-12-hours'
    case 'detachment.shift_time_changed':
      // Topic 'Deployment' has no route for this; the review page's default filter (Needs review) lists it.
      return '/dashboard/admin/clients/idof/shift-changes'
    case 'detachment.auto_closed': {
      // The store's profile page (where Reactivate -> it was a mistake lives); a non-UUID is never put in a URL.
      const id = p.detachment_id
      return typeof id === 'string' && UUID_RE.test(id)
        ? `/dashboard/admin/clients/detachments/${id}`
        : '/dashboard/admin/anomalies/ended-manhours-still-active'
    }
    case 'idof.accounting_notice':
      return '/dashboard/admin/clients/idof'
    case 'idof.accounting_waiting':
      return '/dashboard/admin/clients/idof/waiting-on-accounting'
    case 'idof.paper_trail_nudge':
      return '/dashboard/admin/clients/idof'
    case 'augmentation_filed':
      return '/dashboard/admin/clients/idof/augmentation'
    case 'augmentation_closeout_summary':
      return '/dashboard/admin/clients/idof'
    case 'augmentation_stale_pending':
      return '/dashboard/admin/clients/idof/augmentation'
    case 'augmentation_closeout_due':
      return '/dashboard/admin/clients/idof/augmentation'
    case 'cron.health_alert':
      // Cron health alerts carry no payload URL and sit under the 'System'
      // topic (no topic-level route). Link straight to the Cron Health page —
      // matches the resource_type='cron' routing in lib/dashboard/inbox-href.ts.
      return '/dashboard/admin/cron-health'
    case 'cron.health_digest':
      // Weekly green-light digest — same destination as the alert kind.
      return '/dashboard/admin/cron-health'
    case 'mcdo_import.reminder_due':
      return '/dashboard/reports/securityassistant/mcdonalds/stores/import'
    case 'soundoff.dtr_divergence':
      return '/dashboard/admin/manhour/dtr-divergence'
    case 'mcdo_store.closed_needs_offboarding':
      return '/dashboard/admin/anomalies/closed-store-active-guards'
    case 'experience.drain_alert':
      return '/dashboard/admin/human-resources/experience?preset=30d'
    case 'doc201_renewal.submitted':
    case 'doc201_renewal.aging':
      return '/dashboard/admin/deployment/expiring-files?tab=renewals'
    // The Overview opens on FreshnessNote — the per-type chips and the amber
    // "behind that import" line, which is the whole subject of all three.
    // doc201_import.stale had no case at all and fell through to a topic
    // fallback that does not cover 'Deployment', so it has been landing
    // unclickable; it joins them here.
    case 'doc201_import.stale':
    case 'doc201_import.columns_dropped':
    case 'doc201_import.column_stale':
      return '/dashboard/admin/deployment/expiring-files?tab=overview#freshness'
    // The heads-up is about a batch to Finish or Discard, which only the Import
    // page offers.
    // Weekly overdue hard-copy digest: the Overview 'Hard copies outstanding' card on its Overdue promises view (HardCopiesSection reads ?copyview).
    case 'doc201.overdue_promises_digest':
      return '/dashboard/admin/deployment/expiring-files?tab=overview&copyview=overdue#hard-copies'
    // Weekly count of licence changes made without the 201 screens: the Overview card of that name (section id license-offscreen).
    case 'doc201.license_offscreen_digest':
      return OFFSCREEN_CARD_HREF
    // Licence notices for guards with no reachable supervisor (HR copy): the sweep stores the list link; only a local path is trusted.
    case 'doc201.licence_expiring_no_supervisor':
    case 'doc201.licence_expired_no_supervisor':
    case 'doc201.licence_expired_on_duty_no_supervisor': {
      const stored = typeof p.href === 'string' && /^\/[^/]/.test(p.href) ? (p.href as string) : null
      return stored ?? `/dashboard/admin/deployment/expiring-files?tab=licences&window=${key === 'doc201.licence_expiring_no_supervisor' ? '30' : 'expired'}&pending=0`
    }
    // Weekly deployment-statistics digest (owner / department managers): the stored copy lives on the Past digests page.
    case 'deployment_stats.weekly_digest':
    case 'deployment_stats.weekly_digest_department':
      return '/dashboard/admin/deployment/statistics/digests'
    // UIR -> McDo form auto-send (spec D14/D15/D16): every kind opens the admin McDo UIR Stats page.
    case 'mcdo_form.form_changed':
    case 'mcdo_form.send_failing':
    case 'mcdo_form.ai_unavailable':
    case 'mcdo_form.uncertain':
    case 'mcdo_form.canary_ready':
    case 'mcdo_form.stalled':
    case 'mcdo_form.new_cap_reached':
    case 'mcdo_form.reconcile_repaired':
      return '/dashboard/admin/mcdo-uir-stats'
    // AI grammar: an API account ran out of credit / was refused; the AI Grammar settings tab shows both accounts and the reset.
    case 'ai_grammar.key_exhausted':
      return '/dashboard/admin/settings?tab=ai-grammar'
    case 'doc201_import.unfinished':
      return '/dashboard/admin/deployment/expiring-files/import'
    // A supervisor flagged a guard's address: HR's queue, on the standalone route (reachable for every admin, not only Deployment viewers).
    case 'accessibility_address_flag_opened':
      return '/dashboard/admin/address-flags'
    case 'experience.drain_recalibrated':
      return '/dashboard/admin/human-resources/experience/drain-calibration'
    case 'experience.milestone_nudge':
      return '/dashboard/admin/human-resources/experience/awards'
    case 'sa_payroll.correction_requested': {
      // the Corrections page highlights the request; a non-UUID is never put in a URL
      const id = p.correctionId ?? p.correction_id
      return typeof id === 'string' && UUID_RE.test(id)
        ? `/dashboard/reports/admin/sa-payroll/corrections?correction=${id}`
        : '/dashboard/reports/admin/sa-payroll/corrections'
    }
    case 'report.reassigned':
      // payload.kind distinguishes UIR vs Critical Incident reassignments.
      // CI reassigns also land on the UIR queue when kind is absent (safe default).
      return p.kind === 'critical_incident'
        ? '/dashboard/reports/securityassistant/critical-incident'
        : '/dashboard/reports/securityassistant/uir'
  }

  // 3. Topic-level fallback (registry-driven).
  switch (topic) {
    case 'Onboarding & Training':
      return '/dashboard/admin/training/dashboard'
    case 'DAR & Coverage':
      return '/dashboard/admin/manhour/dar'
    case 'Compliance & Discipline':
      return '/dashboard/admin/discipline-cases'
    case 'Accounts & Access':
      return '/dashboard/admin/users'
    case 'Allowance & Pay':
      return '/dashboard/admin/human-resources/supervisors?view=allowance'
    case 'Website & Leads':
      return '/dashboard/admin/website-leads'
    case 'Manpower & Manhour':
      return '/dashboard/admin/anomalies/idof-hours-drift'
  }

  return null
}

/** One secondary action on a notification row (a second button beside "Open"). */
export type NotificationAction = { label: string; href: string }

/**
 * The Assignment Order form for a guard, opened in "review placement" mode (#1907): the destination starts blank and the form
 * refuses to submit until one is chosen. Null for anything that is not a uuid (never put in a URL).
 */
export function reviewPlacementHref(guardId: unknown): string | null {
  return typeof guardId === 'string' && UUID_RE.test(guardId)
    ? `/dashboard/admin/deployment/guard-movement?new=${guardId}&type=assignment_order&review=placement`
    : null
}

/**
 * Secondary actions of an admin notification, computed on the server with the primary href (the bell and the inbox render them as
 * given, never recompute). Today: the loan return check, where the nightly job closed a loan without moving the guard, gets
 * "Review placement". Both reasons (not_moved, several_loans) get it: the Assignment Order filing accepts a guard still `borrowed`
 * with other open loans (gm_file_movement checks only the expected status; createAOLikeMovement refuses terminal statuses and
 * blocking tags only).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function adminNotificationActions(kind: string, payload: Record<string, any> | null): NotificationAction[] {
  if (kind !== 'deployment.loan_return_check') return []
  const href = reviewPlacementHref(payload?.guard_id)
  return href ? [{ label: 'Review placement', href }] : []
}
