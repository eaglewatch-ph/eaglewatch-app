// lib/guard-requests/types.ts
//
// Shared types for the Guard Requests feature. Mirror the DB CHECK constraints.

import type { StoreClosedInfo } from '@/lib/movements/closed-store'

export type RequestType =
  | 'vacation_leave'
  | 'swap_day_off'
  | 'consecutive_day_off'
  | 'transfer'

// Canonical request-type labels — the single source of truth for every
// surface that maps a request type to a display label (admin
// guard-request-config, GuardRequestRowActions, the request detail page,
// RequestTypeTiles, the guard-home / supervisors-portal request cards,
// quick-file, the CSV export, and the notification email templates all
// import this instead of keeping their own copy).
//
// Two space-constrained surfaces spread-override it locally with shorter
// Swap/Consec labels rather than importing it as-is:
//   - CalendarBranch.tsx (calendar-bar chips — width-constrained)
//   - render-personal.ts (compact notification-card copy)
export const REQUEST_TYPE_LABEL: Record<RequestType, string> = {
  vacation_leave:      'Vacation Leave',
  swap_day_off:        'Swap Day-off',
  consecutive_day_off: 'Consecutive Day-off',
  transfer:            'Transfer',
}

export type RequestStatus = 'pending' | 'flagged' | 'cancelled' | 'approved'

export type SupervisorRecommendation = 'yes' | 'no' | 'for_revision'

export type CoguardVote = 'agree' | 'disagree' | 'no_response'

export type ActorRole = 'supervisor' | 'admin' | 'cron'

export type GuardRequestRow = {
  id: string
  request_type: RequestType
  status: RequestStatus
  subject_guard_id: string
  filing_supervisor_id: string
  detachment_id: string
  start_date: string                          // YYYY-MM-DD
  end_date: string | null
  date_submitted: string                      // YYYY-MM-DD
  reason: string | null
  location_during_leave: string | null
  request_letter_url: string | null
  proof_ticket_url: string | null
  guard_address_changed: boolean | null
  guard_new_address: string | null
  guard_performance_rating: number | null     // 1–5
  unused_recruit_benefit: string | null
  supervisor_recommendation: SupervisorRecommendation | null
  supervisor_reason: string | null
  supervisor_remarks: string | null
  admin_note: string | null
  admin_assigned_detachment_id: string | null
  materialized_movement_id: string | null
  filed_at: string
  approved_at: string | null
  approved_by: string | null
  flagged_at: string | null
  flagged_by: string | null
  cancelled_at: string | null
  cancelled_by: string | null
  cancelled_actor_role: 'supervisor' | 'admin' | null
  created_at: string
}

export type SubmitResult<T = { id: string }> =
  | {
      ok: true
      data: T
      /** A warning to toast after the success toast: the request changed but a step needs a person (the guard was put back without a
       *  store, or could not be put back at all). Set only by cancelRequest / unapproveRequest. */
      followUp?: string
      /** Set only by cancelRequest / unapproveRequest, and only when the SERVER put the guard back without a store (the confirm was
       *  honored and the store was closed at the lock). The client words its success toast and the anomalies link on this. */
      restoredWithoutStore?: true
      /** With `restoredWithoutStore`: the status the revert's own transaction wrote (#3116 R3), for "Reassign to an open store". */
      restoredStatus?: string
      /** With `restoredWithoutStore`: the follow-up's OTHER warnings, without the "restored without a store" sentence (which "Reassign to an open store" supersedes). */
      otherFollowUp?: string
    }
  | {
      ok: false
      error: string
      /** cancelRequest / unapproveRequest only: restoring the guard would put them on a store that has since closed. Nothing was changed;
       *  an admin may retry with `confirmClosedStore: true` to restore the guard WITHOUT a store. */
      storeClosed?: StoreClosedInfo
      /** cancelRequest / unapproveRequest / approveRequest: the expired-licence duty block refused (nothing changed). `canOverride` (a Deployment
       *  editor, decided in SQL) is what lets the UI offer the reason box and retry with `licenceOverrideReason`. */
      licenceBlocked?: import('@/lib/movements/licence-gate').LicenceBlocked
      /** cancelRequest / unapproveRequest only: the revert's reply was lost (the restore's `unknown`), so the change MAY have committed.
       *  Lets "Reassign to an open store" tell a lost reply from a refusal (the caller then repaints once). */
      outcomeUnknown?: true
      /** cancelRequest / unapproveRequest only, with `storeClosed` / `licenceBlocked`: the movement the admin is being asked about. The confirm retry
       *  sends it back as `expectedMovementId`, so a request re-linked to another movement meanwhile is refused, not rolled back (R4-B1). */
      movementId?: string
      /** With `movementId`: the store a restore would put the guard on (a transfer's home store). The confirm retry sends it back as
       *  `expectedRestoreDetachmentId`, so a request that now restores to another store is refused, not rolled back to it (R1-B3). */
      restoreDetachmentId?: string
    }

// Notification kinds used by Guard Requests (also referenced from server actions)
export const NOTIFICATION_KINDS = [
  'vote_needed',
  'vote_cast',                  // supervisor: a co-guard voted
  'vote_cast_disagree',         // admin: a co-guard voted Disagree
  'request_new_in_queue',       // admin: new request to review
  'request_approved',
  'request_flagged',
  'request_cancelled',
  'request_resubmitted',
  'request_materialized',
  'request_auto_returned',
  // Fired by the guard-requests-materialize Vercel cron route when an approved
  // request's subject guard went permanently out before start_date — event
  // 'materialization_blocked' in EVENT_TO_KIND / recipientsForEvent, targeting
  // the filing supervisor. (Until the Node move this was inserted directly by
  // the pg_cron RPC.)
  'request_materialization_blocked',
  'dar.idof_shortfall',
  'dar.idof_review_requested',
  'dar.empty_pool_blocked',
  'dar.dc_reminder',
  'dar.late_submission',
  'dar.deadline_missed',
  'dar.coverage_granted',
  'dar.relief_required',
  'allowance_tier_crossed',
  // IDOF accounting notice (PR3 D2) — fired from createIdof / count-affecting
  // updateIdof (app/dashboard/admin/clients/detachments/[id]/idofs/actions.ts) and
  // the Command Center "Notify accounting" button, via notifyAdmins (registry-driven).
  // KIND_LABELS exhaustiveness + registry seed + OPTIONAL_NOTIFICATIONS.
  'idof.accounting_notice',
  'account_link_pending',
  'movement_discipline_case_filed',
  // Movement filer notifications (PR4) — fired to the movement's filer
  // (submitted_by) when an admin acts on it. movement_flagged is mandatory.
  'movement_acknowledged',
  'movement_flagged',
  'movement_approved_back_to_duty',
  'movement_back_to_duty',
  'crosscheck.audit_pending',
  'crosscheck.response_recorded',
  // Arrival Sound-off (PR5c) — fired by the overdue/reminder sweep
  // (lib/deployment-soundoff/sweep.ts via lib/deployment-soundoff/notifications.ts).
  // overdue → deployment officers (admin pool) + the detachment's supervisor (mandatory);
  // reminder → the guard, pre-deadline (optional).
  'arrival_soundoff_overdue',
  'arrival_soundoff_reminder',
  // Two-tier escalation when STILL overdue past the escalation windows (both mandatory):
  //   officer  → deployment officers (broad admin pool), tier-1 (~120m after deadline);
  //   manager  → deployment manager (deployment-classified admins only), tier-2 (~24h).
  // Split into two kinds so the notification-settings registry can route + toggle each
  // tier independently (one shared kind could not represent two distinct fan-outs).
  'arrival_soundoff_officer_escalation',
  'arrival_soundoff_manager_escalation',
  // Document expiry (Expiring Files) — fired by the daily reminder sweep
  // (lib/employees/document-reminder-sweep.ts via notifySupervisors / notifyByRoles,
  // NOT fanOutNotifications). Registered here only for KIND_LABELS exhaustiveness.
  'document.expiring',
  'document.expired',
  // AWOL (Unverified) auto-flip — fired by the daily sweep
  // (lib/movements/awol-sweep.ts → lib/movements/awol-notify.ts via
  // notifySupervisors + a direct guard notifications insert/email, NOT
  // fanOutNotifications). Registered here for KIND_LABELS exhaustiveness +
  // notification_registry seed (PR3). Mandatory (action-required) — omitted
  // from OPTIONAL_NOTIFICATIONS.
  'awol_unverified_flip',
  // LMS exam final-attempt failure (Onboarding & Training, Plan 3). Fired by
  // app/dashboard/training/exam/actions.ts (notifySupervisors + notifyAdmins,
  // NOT fanOutNotifications). Registered here for KIND_LABELS exhaustiveness +
  // notification_registry seed. Optional (registry mandatory:false).
  'training.exam_failed_final',
  // LMS passwordless training invite (Onboarding & Training, Plan 4). Fired by
  // app/dashboard/admin/training/invite-actions.ts (notifyAdmins, NOT
  // fanOutNotifications). Registered here for KIND_LABELS exhaustiveness +
  // notification_registry seed. Optional (registry mandatory:false).
  'training.invite_sent',
  // LMS HR-dashboard kinds (Onboarding & Training, Plan 5). guard_stuck is fired
  // by the per-row/bulk Nudge action (notifySupervisors + notifyAdmins) AND the
  // daily training-stuck-sweep cron; onboarding_completed is fired by
  // recomputeAndFlipEnrollment (notifyAdmins) when a guard finishes. Both NOT
  // fanOutNotifications. Registered here for KIND_LABELS exhaustiveness +
  // notification_registry seed. guard_stuck is mandatory (action-required,
  // omitted from OPTIONAL); onboarding_completed is optional (registry mandatory:false).
  'training.guard_stuck',
  // GUARD-PERSONAL sibling of training.guard_stuck (which goes to the guard's
  // supervisors + HR admins). Fired by the SAME daily training-stuck-sweep cron
  // (lib/training/stuck-sweep.ts) via a direct `notifications` insert, so the
  // person who actually owes the training hears about it — until this existed,
  // the only nudge went to other people. That is the 2026-08-17 activation gap:
  // 60 of 81 supervisors with an account had never opened the portal, so nothing
  // ever told them a track was waiting. Optional (registry mandatory:false).
  // Channels: in_app for guards with a login; EMAIL FALLBACK for login-less
  // guards with an address on file (mirrors training.refresher_due_personal).
  'training.guard_stuck_personal',
  'training.onboarding_completed',
  // LMS module re-certification (Plan recert, PR2). Fired by the daily training-recert-sweep
  // cron (lib/training/recert-sweep.ts → notifySupervisors, NOT fanOutNotifications) to the
  // guard's detachment supervisor when a module's refresher is due_soon / overdue. Optional
  // (registry mandatory:false). route_via_registry:true so the headless cron can resolve it.
  'training.refresher_due',
  // LMS module re-certification — GUARD-PERSONAL sibling of training.refresher_due. Fired by
  // the SAME daily training-recert-sweep cron (lib/training/recert-sweep.ts) via a direct
  // `notifications` insert to the guard's own login(s), so the guard — not just their
  // supervisor — is nudged when their module refresher is due_soon / overdue. Optional
  // (registry mandatory:false). Channels: in_app for guards with a login; EMAIL FALLBACK for
  // login-less guards with an address on file (mirrors lib/movements/awol-notify.ts).
  'training.refresher_due_personal',
  // LMS onboarding-completed — GUARD-PERSONAL sibling of training.onboarding_completed
  // (which goes to HR admins). Fired by recomputeAndFlipEnrollment when the guard's default
  // curriculum flips to complete, so the guard hears it from the app rather than only
  // discovering the progress bar hit 100%. Carries the "certificate is issued by the office"
  // line — guards can't print their own (the cert route is admin-gated). Optional (registry
  // mandatory:false). Channels: in_app for guards with a login; EMAIL FALLBACK for
  // login-less guards with an address on file (mirrors training.refresher_due_personal).
  'training.onboarding_completed_personal',
  // LMS retro-enforcement personal grace-warning (Plan retro, PR4b). Fired by the daily
  // retro-warning sweep cron to the individual guard when an enforced curriculum is about to
  // restrict their access. Optional (registry mandatory:false). NOT fanOutNotifications.
  'training.retro_warning',
  // Website Leads assignee notice (PR6b). Fired by assignLead in
  // app/dashboard/admin/website-leads/actions.ts via a direct `notifications`
  // insert (createAdminClient), NOT fanOutNotifications. Registered here for
  // KIND_LABELS exhaustiveness + notification_registry seed. Optional (registry
  // mandatory:false).
  'website.lead_assigned',
  // DMC signed-copy notice to each Manhour admin / manager (#2508). Fired by notifyDmcSignedBySa (lib/dmc/signed-scan-notify.ts) via
  // resolveDispatch + a direct `notifications` insert, NOT fanOutNotifications. Not an opt-out kind (not in public.optional_notification_kinds()).
  'dmc.signed_scan_by_sa',
  // Signed-DMC overdue notices (#3242), fired by the daily dmc-signed-overdue cron (lib/dmc/overdue-reminder.ts) via resolveDispatch + a direct
  // `notifications` insert, NOT fanOutNotifications: one reminder to the SA per overdue store-period, and one count notice a day to the Manhour
  // admins / managers. Not opt-out kinds (not in public.optional_notification_kinds()); the Settings registry switch turns either off.
  'dmc.signed_overdue_sa',
  'dmc.signed_overdue_admin_count',
  // Critical Incident ownership (ci-case-hygiene). Fired by assignIncident /
  // bulkAssignIncidents via a direct `notifications` insert, NOT fanOutNotifications.
  'critical_incident.assigned',
  // Critical Incident owner digest (ci-stats Task 17) — the 07:00 PHT cron's
  // per-owner copy of the morning board (cases past target / CCTV outstanding),
  // fired by app/api/cron/ci-ops-digest/route.ts via resolveDispatch +
  // a direct `notifications` insert, NOT fanOutNotifications. Registry rows
  // already seeded by the applied ci_stats_rpc migration (D18g).
  'critical_incident.owner_digest',
  // Critical Incidents "Nudge owner": an admin reminds the owner (else the filer) of an unresolved case. Fired by nudgeCiOwner
  // (app/dashboard/reports/securityassistant/critical-incident/nudge-actions.ts) via a direct `notifications` insert, NOT
  // fanOutNotifications. Mandatory (action-required reminder, omitted from OPTIONAL).
  'critical_incident.nudge',
  // Discipline Cases "Nudge" (PR2). Fired by nudgeDisciplineCase
  // (app/dashboard/admin/discipline-cases/nudge-actions.ts) via a direct
  // `notifications` insert (createAdminClient) to the discipline classification,
  // NOT fanOutNotifications. Registered here for KIND_LABELS exhaustiveness +
  // notification_registry seed. Mandatory (action-required, omitted from OPTIONAL).
  'discipline.stalled_case_nudge',
  // Accessibility overdue nudge (personal) — fired by an admin (per-row / bulk
  // "Nudge all overdue") from the Accessibility page AND by the weekly
  // accessibility-nudge cron, via lib/accessibility/nudge.ts. Channels: in-app +
  // email. MANDATORY (compliance — the target is locked out until they file).
  'accessibility_overdue_nudge',
  // Accessibility overdue digest (supervisor) — one grouped notification per
  // detachment when overdue guards are nudged, via notifySupervisors
  // (route_via_registry=true). MANDATORY.
  'accessibility.overdue_digest',
  // SA payroll optional notices. The three personal ones are sent to the SA's own
  // login(s) by lib/sa-payroll/open-duty-nudge.ts, lib/sa-payroll/unsubmitted-nudge.ts
  // and lib/sa-payroll/corrections/notify.ts (each already skips a login whose pref is
  // false); the period digest goes to admins from lib/sa-payroll/period-digest.ts via
  // notifyAdmins (the email and the in-app summary both honour the switch; admin in-app rows are filtered at read time by v_notification_center).
  'sa_payroll.open_duty_nudge',
  'sa_payroll.unsubmitted_nudge',
  'sa_payroll.correction_decided',
  'sa_payroll.period_digest',
  // Deployment statistics Monday email (PR 5b): admin-registry kinds sent by app/api/cron/deployment-stats-weekly-digest via lib/deployment-stats/weekly-digest-send.ts
  // (own claim + Resend send, NOT fanOutNotifications). The first goes to super admins (owner audience), the second to department managers (one email per
  // department they manage). Optional: each recipient can switch their own copy off in Settings > Notifications; the cron reads prefs[kind] === false.
  'deployment_stats.weekly_digest',
  'deployment_stats.weekly_digest_department',
  // SA payroll day flag (A2 day reviews, PR 2). An admin flags one day of a pending half-month payroll; the SA's own login(s)
  // get an in-app notice from lib/sa-payroll/day-flag-notify.ts via a direct `notifications` insert, NOT fanOutNotifications.
  // Optional (an SA may switch it off). Registry row + optional-kinds list: 20261104150100_sa_payroll_day_flags.sql.
  'sa_payroll.day_flagged',
  // Hard-copy promise reminders (doc201 hard/soft copy, section 5): fired by the daily promise sweep via the outbox RPCs, NOT fanOutNotifications.
  'doc201.hard_copy_due_soon',
  'doc201.hard_copy_due',
  'doc201.hard_copy_overdue',
  // Security licence notices (PR 2 of the licence chip design): fired by the daily licence sweep and Notify now through the licence outbox RPCs
  // (lib/doc201/licence-notice-sweep.ts), NOT fanOutNotifications. Registry-mandatory: no OPTIONAL_NOTIFICATIONS entry. The `_no_supervisor`
  // kinds are the HR (admin inbox) copy for guards with no reachable supervisor.
  'doc201.licence_expiring',
  'doc201.licence_expired',
  'doc201.licence_expiring_no_supervisor',
  'doc201.licence_expired_no_supervisor',
  // Daily on-duty stage (migration 20261227100200): supervisors, or HR when the person has no reachable supervisor.
  'doc201.licence_expired_on_duty',
  'doc201.licence_expired_on_duty_no_supervisor',
  // Resignation-letter reminders (#2607): written by resignation_notice_run (SQL, nightly cron stage) straight into the recipient's inbox, NOT
  // fanOutNotifications. Registry-mandatory, in-app only: no OPTIONAL_NOTIFICATIONS entry. _sa = the site's supervisor, _hr = HR.
  'resignation_last_day_sa',
  'resignation_last_day_hr',
  // Written by the claims SQL (dar_resolve_claim_clash and the sync trigger, same transaction as the office's choice) into the blocked
  // supervisor's inbox, NOT fanOutNotifications. One kind, payload.outcome = count_at_attempt | counts_elsewhere | nobody_counts.
  // Registry-mandatory, in-app only: no OPTIONAL_NOTIFICATIONS entry.
  'dar.claim_clash_decided',
  // The nightly Resignation filing (#2607 ruling f): written by _resignation_overdue_movement_impl straight into Discipline / Deployment staff's inbox
  // (in-app only, registry-mandatory, recipients decided in SQL: resignation_movement_staff_users()). state 'filed' | 'no_site'.
  'resignation_movement_filed',
  // Supervisors' morning summary and the weekly 'DAR is on, nothing filed' notice (lib/supervisor-summary), written to the supervisor inbox.
  'portal.daily_summary',
  'dar.getting_started',
] as const
export type NotificationKind = typeof NOTIFICATION_KINDS[number]

// Which notifications are optional (user-toggleable) vs mandatory.
// Mandatory ignores prefs; optional defaults to ON.
export const OPTIONAL_NOTIFICATIONS: Set<NotificationKind> = new Set([
  'vote_cast_disagree',
  'request_cancelled',
  'request_materialized',
  'movement_discipline_case_filed',
  // Movement filer notifications: acknowledge / approve-return / back-to-duty
  // are informational and opt-out-able; movement_flagged is mandatory (omitted here).
  'movement_acknowledged',
  'movement_approved_back_to_duty',
  'movement_back_to_duty',
  // DAR coverage grants are informational, not actionable — supervisors can opt out.
  // Deadline-missed and late-submission are mandatory (you can't opt out of "your
  // deadline passed"); dc_reminder is mandatory by design (it's an explicit
  // admin-initiated nudge, not a routine event).
  'dar.coverage_granted',
  // The guard's pre-deadline arrival nudge is opt-out-able; the OVERDUE alert to
  // deployment officers + supervisor is mandatory (omitted here). Both ESCALATION
  // tiers (officer + manager) are likewise mandatory (omitted here).
  'arrival_soundoff_reminder',
  // LMS exam final-attempt failure is informational to the supervisor/HR — opt-out-able.
  'training.exam_failed_final',
  // LMS training-invite-sent is informational to training/HR admins — opt-out-able.
  'training.invite_sent',
  // LMS onboarding-completed is informational to training/HR admins — opt-out-able.
  // (training.guard_stuck is mandatory/action-required — intentionally omitted.)
  'training.onboarding_completed',
  // LMS refresher-due nudge to the supervisor is a routine recurring reminder — opt-out-able.
  'training.refresher_due',
  // LMS refresher-due nudge to the guard themselves is a routine recurring reminder — opt-out-able.
  'training.refresher_due_personal',
  // LMS "you have training waiting" nudge to the guard themselves is a recurring reminder —
  // opt-out-able. (Its SUPERVISOR sibling training.guard_stuck stays mandatory: an admin
  // must not be able to mute the chase-up for somebody else's training.)
  'training.guard_stuck_personal',
  // LMS "you finished your onboarding training" notice to the guard is a congratulation, not
  // an action item — opt-out-able.
  'training.onboarding_completed_personal',
  // LMS retro-enforcement personal grace-warning is a periodic reminder — opt-out-able.
  'training.retro_warning',
  // Website Leads assignee notice — informational to the assignee, opt-out-able.
  'website.lead_assigned',
  // CI owner notice — informational to the new owner, opt-out-able.
  'critical_incident.assigned',
  // CI owner morning digest — informational recap, opt-out-able (mirrors
  // 'critical_incident.assigned' above).
  'critical_incident.owner_digest',
  // IDOF accounting notice (PR3 D2) is informational to accounting — opt-out-able.
  'idof.accounting_notice',
  // SA payroll reminders are routine nudges to the SA (open-duty / unsubmitted form) and an
  // informational outcome notice (correction decided), and the admin period digest is a
  // recap — all opt-out-able.
  'sa_payroll.open_duty_nudge',
  'sa_payroll.unsubmitted_nudge',
  'sa_payroll.correction_decided',
  'sa_payroll.period_digest',
  // The Monday Deployment statistics emails are an informational recap: opt-out-able (super admins / department managers).
  'deployment_stats.weekly_digest',
  'deployment_stats.weekly_digest_department',
  // A flag on one payroll day is an informational heads-up to the SA, not an approval step: opt-out-able.
  'sa_payroll.day_flagged',
  // Hard-copy promise reminders — routine reminders, opt-out-able.
  'doc201.hard_copy_due_soon',
  'doc201.hard_copy_due',
  'doc201.hard_copy_overdue',
  'dar.getting_started',
])

// Kinds the inbox collapses into per-day digest cards. Used by the inbox
// UI to fold N notifications of the same kind (filed in the same calendar
// day) into a single stacked card with an expand affordance. Anything
// outside this set renders one card per notification.
//
// Rule of thumb for inclusion: the kind is "fan-out heavy" — one upstream
// action (a supervisor filing 10 swaps, an admin pushing through a
// queue) tends to produce many rows that the recipient processes as a
// batch. Per-request kinds (approved/flagged/cancelled/materialized)
// stay un-digested so the recipient sees each affected request distinctly.
export const DIGESTIBLE_KINDS: Set<NotificationKind> = new Set([
  'vote_needed',
  'request_new_in_queue',
  'request_resubmitted',
])

// Human-readable labels used by the preferences UI. Kept in this file
// (not the prefs page) so anything else that surfaces notification kinds
// — a future audit log, a digest mailer — has one source of truth.
export const KIND_LABELS: Record<NotificationKind, string> = {
  vote_needed:           'Co-guard agreement requested (your vote is needed)',
  vote_cast:             'A co-guard agreed to your request',
  vote_cast_disagree:    'A co-guard disagreed with a request',
  request_new_in_queue:  'A new request needs review',
  request_approved:      'Your request was approved',
  request_flagged:       'Your request was flagged for revision',
  request_cancelled:     'A request was cancelled',
  request_resubmitted:   'A flagged request was resubmitted',
  request_materialized:  'Your leave / DO starts today',
  request_auto_returned: 'Your status returned to On Duty',
  // Mandatory on purpose (absent from OPTIONAL_NOTIFICATIONS): the request is
  // dead and only a human can clear it. Muting it would leave an approved
  // request that silently never fires — the exact failure this closes.
  request_materialization_blocked: 'An approved request could not start',
  // DAR-domain kinds. Registered here for KIND_LABELS exhaustiveness, but
  // intentionally absent from EVENT_TO_KIND + recipientsForEvent in
  // notifications.ts — DAR notifications use a separate insert path
  // (lib/notifications/admin-notify + submitDAR action), not fanOutNotifications.
  // Do NOT "complete" the matrix here without first widening NotificationEvent
  // — that would require routing DAR through fanOutNotifications, which the
  // spec explicitly rejected.
  'dar.idof_shortfall':            'DAR IDOF shortfall',
  'dar.idof_review_requested':     'DAR review requested',
  'dar.empty_pool_blocked':        'DAR empty pool',
  'dar.dc_reminder':               'DAR reminder — please file today\'s DAR',
  'dar.late_submission':           'A DAR was submitted past the deadline',
  'dar.deadline_missed':           'DAR deadline missed — no submission yet',
  'dar.coverage_granted':          'You\'ve been granted DAR coverage for a detachment',
  'dar.relief_required':           'Relief coverage requested',
  'allowance_tier_crossed':        'A supervisor\'s tier-derived standard moved after an IDOF change',
  'idof.accounting_notice':        'A new/changed IDOF that accounting should be informed of',
  'account_link_pending':          'A user signed in but could not be auto-linked to an employee record',
  // Movement-domain kinds. Registered here for KIND_LABELS exhaustiveness, but
  // intentionally absent from EVENT_TO_KIND + recipientsForEvent in
  // notifications.ts — movements use a separate insert path
  // (lib/movements/notifications.ts), not fanOutNotifications.
  'movement_discipline_case_filed': 'Discipline-case RBTD filed',
  // Movement filer notifications (PR4). Fired by lib/movements/notifications.ts
  // (fireFilerMovementNotification), not fanOutNotifications.
  'movement_acknowledged':            'Your filed movement was acknowledged',
  'movement_flagged':                 'Your filed movement was flagged',
  'movement_approved_back_to_duty':   'A back-to-duty return you filed was approved',
  'movement_back_to_duty':            'A guard you filed for is back to duty',
  // Crosscheck-domain kinds. Mandatory (not in OPTIONAL_NOTIFICATIONS).
  // Fired by lib/biometrics/reconcile-dar-run.ts (audit_pending) and
  // the supervisor justify action (response_recorded).
  'crosscheck.audit_pending':      'Crosscheck audit awaiting review',
  'crosscheck.response_recorded':  'Crosscheck supervisor response recorded',
  // Arrival Sound-off (PR5c). Fired by lib/deployment-soundoff/notifications.ts
  // (NOT fanOutNotifications). overdue is mandatory; reminder is optional.
  'arrival_soundoff_overdue':      'A guard\'s arrival at a new post is overdue',
  'arrival_soundoff_reminder':     'Reminder: confirm your arrival at your new post',
  'arrival_soundoff_officer_escalation': 'Arrival STILL overdue — escalated to deployment officers',
  'arrival_soundoff_manager_escalation': 'Arrival STILL overdue — escalated to the deployment manager',
  // Document expiry (Expiring Files). Fired by lib/employees/document-reminder-sweep.ts
  // (notifySupervisors / notifyByRoles), NOT fanOutNotifications.
  'document.expiring':             'Document expiring',
  'document.expired':              'Document expired',
  // AWOL (Unverified) auto-flip. Fired by lib/movements/awol-notify.ts
  // (notifySupervisors + direct guard notice), NOT fanOutNotifications.
  'awol_unverified_flip':          'A guard was auto-flipped to AWOL (Unverified)',
  // LMS exam final-attempt failure. Fired by app/dashboard/training/exam/actions.ts
  // (notifySupervisors + notifyAdmins), NOT fanOutNotifications.
  'training.exam_failed_final':    'A guard failed a training exam on their final attempt',
  // LMS passwordless training invite. Fired by app/dashboard/admin/training/invite-actions.ts (notifyAdmins).
  'training.invite_sent':          'A guard was invited to training',
  // LMS HR-dashboard kinds (Plan 5). guard_stuck fired by the Nudge action +
  // the daily training-stuck-sweep cron; onboarding_completed by recomputeAndFlipEnrollment.
  'portal.daily_summary':          'Daily summary for your sites',
  'dar.getting_started':           'DAR is on but nothing has been filed yet',
  'training.guard_stuck':          'Guard stuck in onboarding training',
  'training.guard_stuck_personal': 'You have training waiting',
  'training.onboarding_completed': 'Guard completed onboarding training',
  // LMS module re-certification (PR2). Fired by the daily training-recert-sweep cron.
  'training.refresher_due':        'A guard\'s training refresher is due',
  // Guard-personal sibling — the guard's own copy of the refresher-due nudge.
  'training.refresher_due_personal': 'Your training refresher is due',
  // Guard-personal sibling of training.onboarding_completed — the guard's own "you're done" notice.
  'training.onboarding_completed_personal': 'You completed your onboarding training',
  // LMS retro-enforcement personal grace-warning (PR4b). Fired by the daily retro-warning
  // sweep cron, NOT fanOutNotifications.
  'training.retro_warning':        'A guard was warned an enforced curriculum is about to restrict access',
  // Website Leads assignee notice (PR6b). Fired by assignLead via a direct
  // `notifications` insert, NOT fanOutNotifications.
  'website.lead_assigned':         'A website lead was assigned to you',
  'dmc.signed_scan_by_sa':         'A Security Assistant attached the signed copy of a DMC',
  'dmc.signed_overdue_sa':         'The signed DMC of one of your stores is overdue',
  'dmc.signed_overdue_admin_count': 'Stores are overdue for a signed DMC (daily count)',
  'critical_incident.assigned':    'A critical incident was assigned to you',
  'critical_incident.owner_digest': 'Your critical incident cases past target',
  'critical_incident.nudge':       'A critical incident needs your attention',
  // Discipline Cases "Nudge" (PR2). Fired by nudgeDisciplineCase via a direct
  // `notifications` insert, NOT fanOutNotifications.
  'discipline.stalled_case_nudge': 'A stalled IAS discipline case needs action',
  // Accessibility overdue nudge/digest. nudge fired manually by an admin from
  // the Accessibility admin page (nudge-actions.ts); digest fired to the
  // detachment's supervisor via notifySupervisors. Both optional.
  'accessibility_overdue_nudge':   'Accessibility report overdue',
  'accessibility.overdue_digest':  'Guards overdue on accessibility reports',
  // SA payroll optional notices. Fired by lib/sa-payroll/{open-duty-nudge,unsubmitted-nudge,
  // corrections/notify,period-digest}.ts, NOT fanOutNotifications.
  'sa_payroll.open_duty_nudge':    'SA payroll: a sound-off of yours has no matching Start or End',
  'sa_payroll.unsubmitted_nudge':  'SA payroll: reminder to submit your payroll form',
  'sa_payroll.correction_decided': 'SA payroll: your correction request was approved or declined',
  'sa_payroll.period_digest':      'SA payroll period digest (admins; the email and the in-app summary)',
  // Fired by app/api/cron/deployment-stats-weekly-digest (own send path), NOT fanOutNotifications: intentionally absent from EVENT_TO_KIND + recipientsForEvent.
  'deployment_stats.weekly_digest': 'Deployment statistics weekly digest (email; in-app copy when switched on)',
  'deployment_stats.weekly_digest_department': 'Deployment statistics weekly email (your department)',
  // Fired by lib/sa-payroll/day-flag-notify.ts (direct `notifications` insert), NOT fanOutNotifications: intentionally absent
  // from EVENT_TO_KIND + recipientsForEvent, like the other sa_payroll kinds.
  'sa_payroll.day_flagged':        'SA payroll: an admin flagged a day on your payroll',
  // Fired by the daily promise sweep (app/api/cron/doc201-promise-sweep) through the outbox RPCs, NOT fanOutNotifications: intentionally
  // absent from EVENT_TO_KIND + recipientsForEvent, like document.expiring / training.retro_warning.
  'doc201.hard_copy_due_soon':     'A hard copy is due tomorrow',
  'doc201.hard_copy_due':          'A hard copy is due today',
  'doc201.hard_copy_overdue':      'A hard copy is past its due date',
  // Fired by the licence notice sweep (daily cron + Notify now) through the outbox RPCs, NOT fanOutNotifications: intentionally absent from
  // EVENT_TO_KIND + recipientsForEvent, like the hard-copy kinds above.
  'doc201.licence_expiring':       'A security licence is about to expire',
  'doc201.licence_expired':        'A security licence has expired',
  'doc201.licence_expiring_no_supervisor': 'Security licences about to expire: guards with no supervisor',
  'doc201.licence_expired_no_supervisor':  'Expired security licences: guards with no supervisor',
  'doc201.licence_expired_on_duty': 'People on duty with an expired security licence',
  'resignation_last_day_sa': 'A guard of your site is leaving soon',
  'resignation_last_day_hr': 'A guard with a resignation letter is leaving soon',
  'dar.claim_clash_decided': 'The office decided about a guard on your report',
  'resignation_movement_filed': 'A Resignation was filed automatically',
  'doc201.licence_expired_on_duty_no_supervisor': 'People on duty with an expired security licence: no supervisor',
}

/** Who can ever receive a kind. Drives Settings > Notifications (each role sees its own notices) and the saveNotificationPrefs filter.
 *  admin = the admin tier (isAdminRole). Kept in step with notification_registry.audience for the admin and supervisor entries by
 *  lib/guard-requests/__tests__/kind-audience.test.ts (fixture lib/notifications/__fixtures__/registry-audience.json). */
export type AudienceRole = 'admin' | 'supervisor' | 'sa' | 'guard'
export const KIND_AUDIENCE: Record<NotificationKind, AudienceRole[]> = {
  vote_needed: ['guard'],
  vote_cast: ['supervisor'],
  vote_cast_disagree: ['supervisor', 'admin'],
  request_new_in_queue: ['admin'],
  request_approved: ['supervisor', 'guard'],
  request_flagged: ['supervisor', 'guard'],
  request_cancelled: ['guard', 'supervisor', 'admin'],
  request_resubmitted: ['admin'],
  request_materialized: ['guard'],
  request_auto_returned: ['guard'],
  request_materialization_blocked: ['supervisor'],
  'dar.idof_shortfall': ['admin'],
  'dar.idof_review_requested': ['admin'],
  'dar.empty_pool_blocked': ['admin'],
  'dar.dc_reminder': ['admin', 'supervisor'],
  'dar.late_submission': ['supervisor', 'admin'],
  'dar.deadline_missed': ['supervisor'],        // no registry row / producer yet
  'dar.coverage_granted': ['supervisor'],       // no registry row / producer yet
  'dar.relief_required': ['admin'],             // no registry row / producer yet (dar.relief_recorded is admin)
  allowance_tier_crossed: ['admin'],
  'idof.accounting_notice': ['admin'],
  account_link_pending: ['admin'],
  movement_discipline_case_filed: ['admin'],
  movement_acknowledged: ['supervisor', 'admin'],   // the filer: a supervisor or an admin
  movement_flagged: ['supervisor', 'admin'],
  movement_approved_back_to_duty: ['supervisor', 'admin'],
  movement_back_to_duty: ['supervisor', 'admin'],
  'crosscheck.audit_pending': ['supervisor'],
  'crosscheck.response_recorded': ['admin'],        // no registry row yet
  arrival_soundoff_overdue: ['supervisor'],
  arrival_soundoff_reminder: ['guard'],
  arrival_soundoff_officer_escalation: ['admin'],
  arrival_soundoff_manager_escalation: ['admin'],
  'document.expiring': ['guard'],
  'document.expired': ['guard'],
  awol_unverified_flip: ['guard', 'supervisor', 'admin'],
  'training.exam_failed_final': ['admin', 'supervisor'],
  'training.invite_sent': ['admin'],
  'training.guard_stuck': ['admin', 'supervisor'],
  'training.guard_stuck_personal': ['guard'],
  'training.onboarding_completed': ['admin'],
  'training.refresher_due': ['supervisor'],
  'training.refresher_due_personal': ['guard'],
  'training.onboarding_completed_personal': ['guard'],
  'training.retro_warning': ['guard'],
  'website.lead_assigned': ['admin'],
  'dmc.signed_scan_by_sa': ['admin'],
  'dmc.signed_overdue_sa': ['sa'],
  'dmc.signed_overdue_admin_count': ['admin'],
  'critical_incident.assigned': ['admin', 'supervisor', 'sa'],        // the assignee, whoever that is
  'critical_incident.owner_digest': ['admin', 'supervisor', 'sa'],
  'critical_incident.nudge': ['admin', 'supervisor', 'sa'],           // the owner, else the filer: whoever that is
  'discipline.stalled_case_nudge': ['admin'],
  accessibility_overdue_nudge: ['guard'],
  'accessibility.overdue_digest': ['supervisor', 'admin'],
  'sa_payroll.open_duty_nudge': ['sa'],
  'sa_payroll.unsubmitted_nudge': ['sa'],
  'sa_payroll.correction_decided': ['sa'],
  'sa_payroll.period_digest': ['admin'],
  'deployment_stats.weekly_digest': ['admin'],              // registry audience: owner (super admins); Settings narrows to super_admin (KIND_NARROWING)
  'deployment_stats.weekly_digest_department': ['admin'],   // registry audience: department_manager_global or class_manager targets; Settings narrows to admin-tier logins with a digest-scope manager classification (KIND_NARROWING)
  'sa_payroll.day_flagged': ['sa'],
  'doc201.hard_copy_due_soon': ['guard', 'supervisor'],
  'doc201.hard_copy_due': ['guard', 'supervisor'],
  'doc201.hard_copy_overdue': ['supervisor'],
  'doc201.licence_expiring': ['guard', 'supervisor'],
  'doc201.licence_expired': ['guard', 'supervisor'],
  'doc201.licence_expiring_no_supervisor': ['admin'],
  'doc201.licence_expired_no_supervisor': ['admin'],
  'doc201.licence_expired_on_duty': ['supervisor'],
  'doc201.licence_expired_on_duty_no_supervisor': ['admin'],
  'resignation_last_day_sa': ['supervisor'],
  'resignation_last_day_hr': ['admin'],
  'dar.claim_clash_decided': ['supervisor'],
  'resignation_movement_filed': ['admin'],
  'portal.daily_summary': ['supervisor'],
  'dar.getting_started': ['supervisor', 'admin'],
}
