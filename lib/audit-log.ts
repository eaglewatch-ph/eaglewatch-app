// Server-only audit logger. Writes to public.audit_log via the service-role
// client (lib/supabase/admin.ts), so logging works regardless of RLS or who
// the caller is — including unauthenticated callbacks like the OAuth callback.
//
// Hard rules:
//   - Never throws. Audit logging must not break business operations.
//   - Never logs plaintext PII (SSN, salaries, contact info) — store
//     field-name diffs only, e.g. metadata.changed = ['phone', 'address'].
//   - Always snapshots actor_email lowercased so the row survives user
//     deletion + lets us search by email reliably.
import 'server-only'
import { headers as nextHeaders } from 'next/headers'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { hasSuperAdminRole, isAdminRole } from '@/lib/roles'

// Mirrors the audit_log.actor_role CHECK (latest: 20261012140000_audit_log_actor_role_department_manager.sql).
// A value missing from the CHECK makes the insert fail, and logAuditEvent swallows that error — the row is
// simply lost — so lib/__tests__/audit-log-actor-role.test.ts asserts the two lists match.
export const AUDIT_ACTOR_ROLES = [
  'super_admin', 'department_manager', 'admin', 'supervisor', 'sa', 'guard', 'system', 'anonymous',
] as const
export type ActorRole = (typeof AUDIT_ACTOR_ROLES)[number]

export type AuditActor = {
  id?: string | null
  email?: string | null
  role?: ActorRole
}

export type AuditMetadata = Record<string, unknown>

// Centralized action constants. Use these instead of free-form strings so
// typos surface at compile time and the inventory stays inspectable.
export const AUDIT_ACTIONS = {
  staff: {
    signin:  { success: 'staff.signin.success', failure: 'staff.signin.failure' },
    signout: 'staff.signout',
  },
  user: {
    role:     { grant: 'user.role.grant', revoke: 'user.role.revoke' },
    employee: { link: 'user.employee.link', unlink: 'user.employee.unlink' },
    profile:  { reset: 'user.profile.reset', set_manager_classifications: 'user.profile.set_manager_classifications' },
    account:  { delete: 'user.account.delete' },
    // Written inside the database (20270316100000): a rehired guard's login turned on by itself, left off on an error, or turned on by an admin.
    // replaced (20270411100000): an old login turned off because a new one was linked in its place.
    login:    { restored: 'user.login.restored', restore_skipped: 'user.login.restore_skipped', turned_on: 'user.login.turned_on', replaced: 'user.login.replaced' },
  },
  admin: {
    impersonation: { start: 'admin.impersonation.start', end: 'admin.impersonation.end' },
  },
  settings: {
    updated:         'settings.updated',
    sharing_updated: 'settings.sharing.updated',
    cron_test_alert: 'settings.cron_health.test_alert',
    cron_snooze: 'settings.cron_health.snooze',
  },
  deployment_stats: {
    manual_save: 'deployment_stats.manual_save',
    monthly_pdf_emailed: 'deployment_stats.monthly_pdf_emailed',
    digest_resend: 'deployment_stats.digest_resend',
  },
  movement: {
    create: 'guard_movement.create',
    update: 'guard_movement.update',
    review: 'guard_movement.review',
    delete: 'guard_movement.delete',
    bulk_apply:      'guard_movement.bulk_apply',
    bulk_apply_undo: 'guard_movement.bulk_apply_undo',
    borrowed_return: 'guard_movement.borrowed_return',
    borrowed_extend: 'guard_movement.borrowed_extend',
    /** "Undo without a store" (#1778 3b-1 B5): a bulk undo whose old store had closed, restored with no store. */
    store_closed_unassigned: 'guard_movement.store_closed_unassigned',
    /** A Deployment editor posted (or completed the reversal of) a person whose security licence is expired / missing, with a reason. */
    licence_override: 'guard_movement.licence_override',
    /** A super admin cleared a held (untrusted) movement from the Held movements screen, with a note. */
    held_clear: 'guard_movement.held_clear',
  },
  payroll: {
    period: { open: 'payroll.period.open', close: 'payroll.period.close' },
    /** A payroll batch's own close-grace override changed (metadata old -> new; null = the Settings default). */
    batch: { grace_days_change: 'payroll.batch.grace_days_change' },
  },
  website_lead: {
    update: 'website_lead.update',
    delete: 'website_lead.delete',
    restore: 'website_lead.restore',
    purge: 'website_lead.purge',
  },
  post_inspections: {
    config_change:        'post_inspections.config_change',
    quadrant_change:      'post_inspections.quadrant_change',
    assignment_change:    'post_inspections.assignment_change',
    round_window_change:  'post_inspections.round_window_change',
    template_change:      'post_inspections.template_change',
    question_change:      'post_inspections.question_change',
    submit:               'post_inspections.submit',
    amend:                'post_inspections.amend',
    finding_status:       'post_inspections.finding_status',
    finding_backfill:     'post_inspections.finding_backfill',
    finding_escalate_ias: 'post_inspections.finding_escalate_ias',
    void:                 'post_inspections.void',
    unvoid:               'post_inspections.unvoid',
  },
  dtr: {
    entry: { confirm: 'dtr.entry.confirm', unconfirm: 'dtr.entry.unconfirm', edit: 'dtr.entry.edit' },
    export: { raw: 'dtr.export.raw' },
  },
  soundoff: {
    create: 'soundoff.create',
    edit:   'soundoff.edit',
    delete: 'soundoff.delete',
    // Trash pattern (PR C, 2026-07-02 soundoff-dayoff-followups): guard_soundoffs
    // now soft-deletes (deleted_at) with restore + super-admin purge, matching the
    // sa_soundoff / UIR / CI arc. `delete` above is retained for legacy audit rows.
    soft_delete: 'soundoff.soft_delete',
    restore:     'soundoff.restore',
    purge:       'soundoff.purge',
    // Fired when the day_off submit block refuses a Day-Off because the guard
    // already filed a Start/End for today (worked-beats-day-off precedence).
    // PR B item 2 (2026-07-02 soundoff-dayoff-followups design) — makes the
    // refusal frequency measurable via the audit log.
    day_off_blocked: 'soundoff.day_off_blocked',
  },
  arrival: {
    record:       'arrival.record',
    void:         'arrival.void',
    escalate_ias: 'arrival.escalate_ias',
  },
  ddo: {
    generate:      'ddo.generate',
    void:          'ddo.void',
    bulk_generate: 'ddo.bulk_generate',
    regen_request: 'ddo.regen_request',
    regen_dismiss: 'ddo.regen_dismiss',
    email:         'ddo.email',
    email_test:    'ddo.email_test',
    email_pause_set: 'ddo.email_pause_set',
  },
  discipline: {
    email_test: 'discipline.email_test',
  },
  accessibility: {
    nudge: 'accessibility.nudge_overdue',
    contact_use_old_site: 'accessibility.contact_use_old_site',
    civil_use_old_site: 'accessibility.civil_use_old_site',
  },
  travel_grade: {
    accept:       'travel_grade.accept_computed',
    geocode_row:  'travel_grade.geocode_home',
    geocode_bulk: 'travel_grade.geocode_bulk',
    route_row:    'travel_grade.route_row',
    address_dismiss:   'travel_grade.address_dismiss',
    address_undismiss: 'travel_grade.address_undismiss',
  },
  audit: {
    purge: 'audit_log.purge',
  },
  rate_limit: {
    exceeded: 'rate_limit.exceeded',
  },
  notification_registry: {
    update: 'notification_registry.update',
    email_pause: 'notification_registry.email_pause',
  },
  soundoff_duplicate: {
    resolve: 'soundoff_duplicate.resolve',
  },
  mcdo_store: {
    update: 'mcdo_store.update',
  },
  store: {
    data_remediation: 'store.data_remediation',
  },
  mcdo_recon: {
    link: 'mcdo_recon.link',
    unlink: 'mcdo_recon.unlink',
    classify: 'mcdo_recon.classify',
    bulk_confirm: 'mcdo_recon.bulk_confirm',
    roving_store: 'mcdo_recon.roving_store',
  },
  mcdo_send: {
    send_anyway: 'mcdo_send.send_anyway',
    retry: 'mcdo_send.retry',
    confirm_types: 'mcdo_send.confirm_types',
    resolve_uncertain: 'mcdo_send.resolve_uncertain',
    clear_duplicate: 'mcdo_send.clear_duplicate',
    send_without_tidy: 'mcdo_send.send_without_tidy',
    pick_store: 'mcdo_send.pick_store',
  },
  mcdo_import: {
    preview: 'mcdo_import.preview',
    commit: 'mcdo_import.commit',
    revise: 'mcdo_import.revise',
    revert: 'mcdo_import.revert',
    discard: 'mcdo_import.discard',
  },
  idof: {
    hours_match: 'idof.hours_match',
    hours_unmatch: 'idof.hours_unmatch',
    hours_change: 'idof.hours_change',
    import_preview: 'idof.import_preview',
    import_commit: 'idof.import_commit',
    import_revert: 'idof.import_revert',
    accounting_notified: 'idof.accounting_notified',
    accounting_mark: 'idof.accounting_mark',
    accounting_recipients_edit: 'idof.accounting_recipients.edit',
  },
  augmentation: {
    file:       'augmentation.file',
    approve:    'augmentation.approve',
    reject:     'augmentation.reject',
    unapprove:  'augmentation.unapprove',
    end_date:   'augmentation.end_date',
    closeout:   'augmentation.closeout',
    tenant_jrf: 'augmentation.tenant_jrf',
  },
  deviation: {
    extension: {
      review:        'deviation.extension.review',
      bulk_review:   'deviation.extension.bulk_review',
      audit_approve: 'deviation.extension.audit_approve',
    },
    undertime: {
      review:        'deviation.undertime.review',
      bulk_review:   'deviation.undertime.bulk_review',
      audit_approve: 'deviation.undertime.audit_approve',
    },
    unmanned:  {
      review:        'deviation.unmanned.review',
      bulk_review:   'deviation.unmanned.bulk_review',
      audit_approve: 'deviation.unmanned.audit_approve',
    },
    recalc: 'deviation.recalc',
  },
  dar: {
    create:           'dar.create',
    submit:           'dar.submit',
    amend:            'dar.amend',
    delete:           'dar.delete',
    relief_record:    'dar.relief.record',
    relief_delete:    'dar.relief.delete',
    handover_save:    'dar.handover.save',
    unmanned_alert:   'dar.unmanned.alert',
    pool_change:           'dar.pool_change',
    idof_review_requested: 'dar.idof_review_requested',
    empty_pool_blocked:    'dar.empty_pool_blocked',
    overshoot_blocked:     'dar.overshoot_blocked',
    coverage_granted:      'dar.coverage_granted',
    coverage_revoked:      'dar.coverage_revoked',
    enrollment_changed:    'dar.enrollment_changed',
    dc_reminder:           'dar.dc_reminder',
    entry_saved:           'dar.entry_saved',
    late_submission:       'dar.late_submission',
    deadline_missed:       'dar.deadline_missed',
    claim_clash_resolved:  'dar.claim_clash_resolved',
    closed_cell_hold_resolved: 'dar.closed_cell_hold_resolved',   // written by dar_resolve_closed_cell_hold inside its own transaction (#2968)
  },
  dmc: {
    conflict_resolved: 'dmc.conflict_resolved',
  },
  post_proposal: {
    draft_saved: 'post_proposal.draft_saved',
    submitted:   'post_proposal.submitted',
    withdrawn:   'post_proposal.withdrawn',
    approved:    'post_proposal.approved',
    rejected:    'post_proposal.rejected',
    idof_linked: 'post_proposal.idof_linked',
  },
  /** Beyond 12 / Unmanned Post supervisor report (lib/beyond-12/actions.ts). Metadata is ids and enums only; a reopen records the reason's LENGTH, never the reason. */
  beyond_12: {
    filed:        'beyond_12.filed',
    updated:      'beyond_12.updated',
    acknowledged: 'beyond_12.acknowledged',
    reopened:     'beyond_12.reopened',
  },
  /** 7th-Day Duty approval (lib/seven-day/actions.ts). Metadata is ids, counts and enums only; never a reason or a note. */
  seven_day: {
    submit:           'seven_day.submit',
    decide:           'seven_day.decide',
    advance_submit:   'seven_day.advance_submit',
    advance_resubmit: 'seven_day.advance_resubmit',
    advance_decide:   'seven_day.advance_decide',
    payroll_export:   'seven_day.payroll_export',
  },
  memorandum: {
    upload: 'memorandum.upload',
  },
  work_experience: {
    create: 'work_experience.create',
    delete: 'work_experience.delete',
  },
  prior_employment: {
    create: 'prior_employment.create',
    update: 'prior_employment.update',
    delete: 'prior_employment.delete',
  },
  milestone_award: {
    prepare: 'milestone_award.prepare',
    award: 'milestone_award.award',
    skip: 'milestone_award.skip',
    revert: 'milestone_award.revert',
  },
  experience_drain_override: {
    set: 'experience_drain_override.set',
    clear: 'experience_drain_override.clear',
  },
  appraisal: {
    create:      'appraisal.create',
    delete:      'appraisal.delete',
    acknowledge: 'appraisal.acknowledge',
  },
  background_investigation: {
    create: 'background_investigation.create',
    delete: 'background_investigation.delete',
  },
  uniform_release: {
    issue:  'uniform_release.issue',
    return: 'uniform_release.return',
    delete: 'uniform_release.delete',
  },
  admin_rbac: {
    user_roles_updated:    'admin_rbac.user_roles.updated',
    restriction_added:     'admin_rbac.restriction.added',
    restriction_removed:   'admin_rbac.restriction.removed',
    restriction_batch:     'admin_rbac.restriction.batch',
  },
  admin_notification: {
    create:           'admin_notification.create',
    acknowledge:      'admin_notification.acknowledge',
    unacknowledge:    'admin_notification.unacknowledge',
    mark_read:        'admin_notification.mark_read',
    mark_unread:      'admin_notification.mark_unread',
  },
  biometric: {
    csv_upload:           'biometric.csv_upload',
    edit_time:            'biometric.edit_time',
    resolve:              'biometric.resolve_violation',
    bulk_ack:             'biometric.bulk_acknowledge',
    publish:              'biometric.publish_batch',
    escalate_ias:         'biometric.escalate_to_ias',
    rerun_reconciliation: 'biometric.rerun_reconciliation',
  },
  crosscheck: {
    supervisor_justify: 'crosscheck.supervisor_justify',
  },
  manhour: {
    archive_upload: 'manhour.archive_upload',
    archive_void:   'manhour.archive_void',
    single_post_escalate_ias: 'manhour.single_post_escalate_ias',
  },
  /** McDonald's DTR page (#699). Metadata holds ids, dates and codes only: no name, no note. */
  timesheet: {
    save: 'timesheet.save', undo: 'timesheet.undo', empty_post: 'timesheet.empty_post', no_order: 'timesheet.no_order',
    ask: 'timesheet.ask', answer: 'timesheet.answer', take_back: 'timesheet.take_back', check: 'timesheet.check',
    open_again: 'timesheet.open_again', copy: 'timesheet.copy', compare: 'timesheet.compare', guard: 'timesheet.guard',
  },
  detachment: {
    status_update:    'detachment.status_update',
    delete:           'detachment.delete',
    merge:            'detachment.merge',
    bulk_status:      'detachment.bulk_status',
    bulk_status_undo: 'detachment.bulk_status_undo',
    bulk_min_years:      'detachment.bulk_min_years',
    bulk_min_years_undo: 'detachment.bulk_min_years_undo',
    master_sheet_pair:   'detachment.master_sheet.pair',
    master_sheet_import: 'detachment.master_sheet.import',
    master_sheet_read:   'detachment.master_sheet.read',
    arrival_soundoff_changed: 'detachment.arrival_soundoff_changed',
    geocode_cron_run: 'detachment.geocode_cron_run',
    data_remediation:         'detachment.data_remediation',
    update:                   'detachment.update',
    backfill_windows:         'detachment.backfill_windows',
    backfill_windows_undo:    'detachment.backfill_windows_undo',
    duty_window_clear:        'detachment.duty_window_clear',
    duty_window_clear_undo:   'detachment.duty_window_clear_undo',
    dq_terminate:             'detachment.dq_terminate',
    dq_terminate_undo:        'detachment.dq_terminate_undo',
    /** Admin sent a store's SA the "confirm this post" note from the store-shifts DQ Fix dialog. */
    dq_notify_sa:             'detachment.dq_notify_sa',
    /** Admin marked a same-client look-alike store pair "Not a duplicate" (Possible duplicate stores card). */
    duplicate_dismiss:        'detachment.duplicate_dismiss',
    duplicate_undismiss:      'detachment.duplicate_undismiss',
    /** Admin linked / unlinked a sub-detachment under a main detachment (Sub-detachments panel). metadata { mainId, subId }. */
    pool_link:                'detachment.pool_link',
    pool_unlink:              'detachment.pool_unlink',
    /** Admin marked a suggested main/sub grouping "Not a pair" (Suggested groupings card), or moved it back. metadata { mainId, subId, mainName, subName, note }. */
    grouping_dismiss:         'detachment.grouping_dismiss',
    grouping_undismiss:       'detachment.grouping_undismiss',
    /** Admin marked shift-time changes reviewed (Shift-time changes page), or took one back. metadata { count, alreadyReviewed, auditIds } / { auditId, reviewedAt }. */
    shift_changes_review:     'detachment.shift_changes_review',
    shift_change_unreview:    'detachment.shift_change_unreview',
    /** The nightly job closed a store whose authorized manhours had all ended. resourceId = detachment_auto_closures.id. */
    auto_closed:              'detachment.auto_closed',
  },
  storeGroup: {
    move:     'store_group.move',
    reassign: 'store_group.reassign',
    rename:   'store_group.rename',
    reliever: 'store_group.reliever',
  },
  /** SA territory proposals (Territories tab). metadata carries ids and counts only, never names or labels. */
  saTerritory: {
    proposal_created: 'sa_territory.proposal_created',
    proposal_renamed: 'sa_territory.proposal_renamed',
    row_set:          'sa_territory.row_set',
    rows_cleared:     'sa_territory.rows_cleared',
    rebased:          'sa_territory.rebased',
    imported:         'sa_territory.imported',
    proposal_discarded: 'sa_territory.proposal_discarded',
    proposal_applied: 'sa_territory.proposal_applied',
  },
  client: {
    update:           'client.update',
    data_remediation: 'client.data_remediation',
    head_sas_set:     'client.head_sas.set',
    ids_import:       'client.ids.import',
    /** Field names, followed detachment ids and counts, never values. */
    requirements_update: 'client.requirements.update',
  },
  client_group: {
    create: 'client_group.create',
    rename: 'client_group.rename',
    delete: 'client_group.delete',
  },
  ias: {
    create:       'ias_record.create',
    void:         'ias_record.void',
    unvoid:       'ias_record.unvoid',
    edit:         'ias_record.edit',
    recordAction: 'ias_record.action_taken',
    attachExplanation: 'ias_record.attach_explanation',
  },
  employee: {
    reclassify: 'employee.reclassify',
    // HR > Supervisors: a reason added to an old promotion or role change; typed "Supervisor since" / position dates (ids only).
    promotion_reason_add: 'employee.promotion_reason.add',
    supervisor_dates_save: 'employee.supervisor_dates.save',
    // Supervisor profile Date of Expiry written through doc201_manual_license_write (ids only, no dates).
    license_expiry_update: 'employee.license_expiry.update',
    archive_guard_code: 'employee.archive_guard_code',
    episode_backfill_date: 'employee.episode_backfill_date',
    episode_backfill_undo: 'employee.episode_backfill_undo',
    episode_backfill_skip: 'employee.episode_backfill_skip',
    episode_backfill_unskip: 'employee.episode_backfill_unskip',
    // Distinct from episode_backfill_date: that one dates a prior-stint marker
    // (both dates + a source flip); these two write only the START of a terminal
    // episode that already has an exit date, and leave `source` alone.
    episode_exit_start_date: 'employee.episode_exit_start_date',
    episode_exit_start_undo: 'employee.episode_exit_start_undo',
    episode_date_edit: 'employee.episode_date_edit',
  },
  employee_offense: {
    create: 'employee_offense.create',
    update: 'employee_offense.update',
    delete: 'employee_offense.delete',
  },
  /** Materials > Promotion Order. resourceId = promotion_orders.id; metadata carries ids and numbers, never names or typed reasons. */
  promotionOrder: {
    create:          'promotion_order.create',
    cancel:          'promotion_order.cancel',
    signatures:      'promotion_order.signatures',
    change_waived:   'promotion_order.change_waived',
    scan_attach:     'promotion_order.scan_attach',
    scan_unreadable: 'promotion_order.scan_unreadable',
  },
  awol: {
    confirm:               'awol.confirm',
    clear:                 'awol.clear',
    dismiss:               'awol.dismiss',
    proof_upload:          'awol.proof.upload',
    proof_remove:          'awol.proof.remove',
    delivery_update:       'awol.delivery.update',
    address_edit:          'awol.address.edit',
    regenerate:            'awol.notice.regenerate',
    permanent:             'awol.permanent',
    notice_generate:       'awol.notice.generate',
    notice_approve:        'awol.notice.approve',
    notice_movement_error: 'awol.notice.movement_error',
    registry_enter:        'awol.registry.enter',
    registry_edit:         'awol.registry.edit',
    backfill:              'awol.backfill',
    last_duty_edit:        'awol.last_duty.edit',
    remail_queue:          'awol.remail.queue',
    remail_cancel:         'awol.remail.cancel',
    remail_repair:         'awol.remail.repair',
    returned_acknowledge:  'awol.returned.acknowledge',
    discipline_file:       'awol.discipline_file',
  },
  training: {
    gate_mode_change: 'training.gate_mode.change',
    // Certificates are HR-issued documents guards can't self-print (the PDF
    // route is admin-gated) — so every render is an admin handing one out,
    // which is exactly the cross-cutting act worth a paper trail.
    certificate_print: 'training.certificate.print',
  },
  uir: {
    approve:            'uir.approve',
    revise:             'uir.revise',
    reject:             'uir.reject',
    return_to_pending:  'uir.return_to_pending',
    bulk_approve:       'uir.bulk_approve',
    bulk_revise:        'uir.bulk_revise',
    bulk_reject:        'uir.bulk_reject',
    bulk_return:        'uir.bulk_return',
    soft_delete:        'uir.soft_delete',
    restore:            'uir.restore',
    purge:              'uir.purge',
    reassign:           'uir.reassign',
    share_link_issued:  'uir.share_link_issued',
    share_link_revoked: 'uir.share_link_revoked',
    share_link_emailed: 'uir.share_link_emailed',
  },
  critical_incident: {
    soft_delete: 'critical_incident.soft_delete',
    restore:     'critical_incident.restore',
    purge:       'critical_incident.purge',
    reassign:    'critical_incident.reassign',
    assign:      'critical_incident.assign',
    email_sent:  'critical_incident.email_sent',
    email_test:  'critical_incident.email_test',
    // Internal "share with staff" audience toggle — NOT ci_share_tokens (the
    // external client-facing link), which keeps its own share_link_* actions.
    // The audit payload records which tier was chosen (see setIncidentSharedAudience).
    shared:   'critical_incident.shared',
    unshared: 'critical_incident.unshared',
    // Admin "Nudge owner" reminder on an unresolved case (see nudgeCiOwner).
    nudge:    'critical_incident.nudge',
  },
  // AI grammar review (docs/superpowers/specs/2026-09-25-ai-grammar-review-design.md §9, §17.4.2, §17.4.5).
  ai_grammar: {
    apply:         'ai_grammar.apply',
    reject:        'ai_grammar.reject',
    switch:        'ai_grammar.switch',
    budget:        'ai_grammar.budget',
    batch_release: 'ai_grammar.batch_release',
    slot_cap:      'ai_grammar.slot_cap',
    slot_reset:    'ai_grammar.slot_reset',
    slot_first:    'ai_grammar.slot_first',
    slot_label:    'ai_grammar.slot_label',
    pilot_tester_add:    'ai_grammar.pilot_tester_add',
    pilot_tester_remove: 'ai_grammar.pilot_tester_remove',
  },
  sa_soundoff: {
    soft_delete: 'sa_soundoff.soft_delete',
    restore:     'sa_soundoff.restore',
    purge:       'sa_soundoff.purge',
    // Admin folds a duty split by an End + quick restart back into one
    // (mergeSplitSaDuty) — the rows it trashes are restorable like any delete.
    merge_split_duty: 'sa_soundoff.merge_split_duty',
  },
  sa_inspection: {
    soft_delete: 'sa_inspection.soft_delete',
    restore:     'sa_inspection.restore',
    purge:       'sa_inspection.purge',
  },
  sa_inspection_ps_sp: {
    soft_delete: 'sa_inspection_ps_sp.soft_delete',
    restore:     'sa_inspection_ps_sp.restore',
    purge:       'sa_inspection_ps_sp.purge',
  },
  sa_inspection_det: {
    soft_delete: 'sa_inspection_det.soft_delete',
    restore:     'sa_inspection_det.restore',
    purge:       'sa_inspection_det.purge',
  },
  sa_inspection_ps_det: {
    soft_delete: 'sa_inspection_ps_det.soft_delete',
    restore:     'sa_inspection_ps_det.restore',
    purge:       'sa_inspection_ps_det.purge',
  },
  sa_payroll: {
    coverup_reviewed: 'sa_payroll.coverup_reviewed',
    // List-level actions on the SA Payroll Approval queue. The single-row
    // approve/deny path is already covered by the DMC's own reviewer_id /
    // reviewed_at / reviewer_notes columns; these two leave no such trace on the
    // row, so they need the audit log: a bulk decision touches many DMCs from
    // one click, and a nudge writes nothing to sa_payroll_dmcs at all.
    bulk_reviewed: 'sa_payroll.bulk_reviewed',
    nudged: 'sa_payroll.nudged',
    // The SA un-submits their own pending DMC to edit and resubmit. The row keeps
    // no trace of it (submitted_at just goes back to null), so it is audited.
    withdrawn: 'sa_payroll.withdrawn',
    /** SA (or an admin on their behalf) submitted a DMC; metadata carries totals + fingerprint version. */
    submitted: 'sa_payroll.submitted',
    /** Post-submit verify read differed; the stored totals were restamped (#2342). metadata: submittedAt (the generation), from/to buckets, totals, fingerprints. Not read by the queue pill. */
    submit_restamped: 'sa_payroll.submit_restamped',
    /** Submit refused for open duties; metadata.openDutyCount + ≤20 openDuties. Read by the queue pill. */
    submit_refused: 'sa_payroll.submit_refused',
    /** An approve was blocked by the change-after-submit re-check; metadata.verdict. */
    approve_blocked: 'sa_payroll.approve_blocked',
    /** Correction asked for. 4a: written for an admin's direct fix (metadata.direct = true). */
    correction_requested: 'sa_payroll.correction_requested',
    /** Correction committed by apply_sa_soundoff_correction; metadata: correctionId, kind, windows, openBefore/openAfter. */
    correction_applied: 'sa_payroll.correction_applied',
    correction_rejected: 'sa_payroll.correction_rejected',   // 4b
    correction_cancelled: 'sa_payroll.correction_cancelled', // 4a: a stranded request cancelled from the Corrections page
    correction_reverted: 'sa_payroll.correction_reverted',
    /** An admin ticked day(s) of a pending DMC; metadata { days, mode: 'days' }. */
    day_reviewed: 'sa_payroll.day_reviewed',
    /** An admin removed their own tick of one day; metadata { date }. */
    day_unreviewed: 'sa_payroll.day_unreviewed',
    /** An admin flagged one day of a pending DMC (A2 day reviews PR 2). metadata: flagId, workDate, saId. NEVER the note text. */
    day_flagged: 'sa_payroll.day_flagged',
    /** An admin cleared an open day flag. metadata: flagId, workDate. */
    day_flag_cleared: 'sa_payroll.day_flag_cleared',
  },
  option_list: {
    create: 'option_list.create',
    rename: 'option_list.rename',
    merge:  'option_list.merge',
    delete: 'option_list.delete',
    undo:   'option_list.undo',
  },
  nct_label: {
    create: 'nct_label.create',
    rename: 'nct_label.rename',
    merge:  'nct_label.merge',
    delete: 'nct_label.delete',
    undo:   'nct_label.undo',
  },
  store_type: {
    create: 'store_type.create',
    rename: 'store_type.rename',
    merge:  'store_type.merge',
    delete: 'store_type.delete',
    undo:   'store_type.undo',
  },
  // HR's applicants line. Metadata: ids and fixed words only, never a name, cell number, room code or screen key.
  applicant: {
    add:       'applicant.add',
    call:      'applicant.call',
    line_move: 'applicant.line_move',
    stage:     'applicant.stage',
    interview: 'applicant.interview_save',
    details:   'applicant.details_update',
    settings:  'applicant.line_settings_save',
    opened:    'applicant.opened',
  },
} as const

type LogInput = {
  action: string
  actor?: AuditActor
  resourceType?: string
  resourceId?: string
  metadata?: AuditMetadata
  // Pass when calling from a Route Handler that has the Request object.
  // Server actions can omit and rely on next/headers.
  request?: Request | { headers: Headers }
}

// The admin tier is resolved before this list (auditActorRole), so it only ranks the field roles.
const ROLE_PRIORITY: ActorRole[] = ['supervisor', 'sa', 'guard']

export function auditActorRole(roles: string[] | undefined): ActorRole {
  if (hasSuperAdminRole(roles)) return 'super_admin'
  if (!roles || roles.length === 0) return 'anonymous'
  // department_manager before admin: mergeAdminRoles() gives every DM the 'admin' bit too, and the log
  // should name the role that granted the access.
  if (roles.includes('department_manager')) return 'department_manager'
  // Any other tier member who is not super_admin logs as 'admin'.
  if (isAdminRole(roles)) return 'admin'
  for (const r of ROLE_PRIORITY) {
    if (roles.includes(r)) return r
  }
  return 'anonymous'
}

export async function readClientHints(req: LogInput['request']): Promise<{ ip: string | null; userAgent: string | null }> {
  let h: Headers | null = null
  try {
    if (req?.headers) {
      h = req.headers
    } else {
      // headers() is async in Next 15; throws if called outside a request scope.
      h = (await nextHeaders()) as unknown as Headers
    }
  } catch {
    h = null
  }
  if (!h) return { ip: null, userAgent: null }
  const xff = h.get('x-forwarded-for')
  const ip  = xff ? xff.split(',')[0].trim() : (h.get('x-real-ip') ?? null)
  return { ip: ip || null, userAgent: h.get('user-agent') }
}

async function resolveActorFromSession(): Promise<AuditActor> {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { role: 'anonymous' }
    const { data: profile } = await supabase
      .from('profiles')
      // profile-roles-ok: the audit snapshot records the actor's stored role as a label; it decides nothing (kept on purpose, #2230)
      .select('roles')
      .eq('id', user.id)
      .maybeSingle<{ roles: string[] }>()
    const email = user.email ?? null
    return {
      id: user.id,
      email: email ? email.toLowerCase() : null,
      role: auditActorRole(profile?.roles),
    }
  } catch {
    return { role: 'anonymous' }
  }
}

/** The actor and client hints logAuditEvent would stamp on a row, for a caller whose audit rows are written INSIDE a
 *  database function (so they commit with the change) instead of through logAuditEvent. Never throws: a failed session
 *  read comes back as the 'anonymous' actor, which such a caller must refuse rather than record. */
export async function resolveAuditContext(
  request?: LogInput['request'],
): Promise<{ actor: AuditActor; ip: string | null; userAgent: string | null }> {
  const actor = await resolveActorFromSession()
  const { ip, userAgent } = await readClientHints(request)
  return { actor, ip, userAgent }
}

/** Same as logAuditEvent but reports whether the row was written (spec §2.4: an import that committed must say so
 *  when its audit row did not land). Never throws. */
export async function logAuditEventChecked(input: LogInput): Promise<boolean> {
  try {
    if (!hasAdminClient()) {
      // Dev environments without service-role configured: degrade silently
      // with a console warn rather than blocking the action.
      console.warn('[audit-log] service-role not configured; skipping', input.action)
      return false
    }
    const actor = input.actor ?? (await resolveActorFromSession())
    const { ip, userAgent } = await readClientHints(input.request)

    const admin = createAdminClient()
    const { error } = await admin.from('audit_log').insert({
      actor_id:      actor.id ?? null,
      actor_email:   actor.email ? actor.email.toLowerCase() : null,
      actor_role:    actor.role ?? 'system',
      action:        input.action,
      resource_type: input.resourceType ?? null,
      resource_id:   input.resourceId ?? null,
      ip,
      user_agent:    userAgent,
      metadata:      input.metadata ?? {},
    })
    if (error) {
      console.error('[audit-log] insert failed', { error, action: input.action })
      return false
    }
    return true
  } catch (e) {
    console.error('[audit-log] unexpected', { error: e, action: input.action })
    return false
  }
}

export async function logAuditEvent(input: LogInput): Promise<void> {
  await logAuditEventChecked(input)
}
