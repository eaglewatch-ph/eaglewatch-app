-- Notification Settings PR2 — route_via_registry flips with audience parity.
-- Doctrine: a flip ships ZERO recipient change. Audiences below are rewritten
-- to exactly express the legacy recipients first; the owner re-targets in
-- Settings afterward (that is the feature this PR turns on).
--
-- Parity verification (live, 2026-07-21):
--   * admin pool: legacy `roles @> {admin}` = 11 profiles; registry adds
--     status='active' = 10. The 1 inactive admin account stops receiving —
--     deliberate improvement (notifying inactive accounts was a latent bug).
--     New target {"t":"all_admins"} == that active admin pool.
--   * discipline nudge audience (discipline class admins+managers, active) = 4;
--     escalation audience (discipline class managers + department managers) = 7.
--     Identical to what the legacy resolvers compute today (same resolveAudience
--     call, now routed through resolveDispatch) — zero change by construction.
--   * detachment_supervisor: registry resolution runs the SAME two queries +
--     fold as legacy notifySupervisors (resolve-audience.ts vs
--     supervisor-notify.ts) — but service-role instead of session-RLS, which
--     FIXES resolution for headless crons (document.expiry_digest) and
--     guard-session callers (training.exam_failed_final).
--   * 54 of 308 active detachments have no detachment_supervisors rows: for
--     arrival_soundoff_overdue those resolve empty -> empty-audience floor ->
--     legacy path -> same supervisor-then-admin-pool fallback as today.

-- ── 1. Audience parity rewrites ──────────────────────────────────────────
UPDATE notification_registry SET audience = '[{"t":"filing_supervisor"}]'::jsonb
  WHERE source='personal' AND key='vote_cast';
UPDATE notification_registry SET audience = '[{"t":"filing_supervisor"},{"t":"all_admins"}]'::jsonb
  WHERE source='personal' AND key='vote_cast_disagree';
UPDATE notification_registry SET audience = '[{"t":"all_admins"}]'::jsonb
  WHERE source='personal' AND key IN ('request_new_in_queue','request_resubmitted','movement_discipline_case_filed','arrival_soundoff_officer_escalation');
UPDATE notification_registry SET audience = '[{"t":"filer"}]'::jsonb
  WHERE source='personal' AND key IN ('movement_acknowledged','movement_approved_back_to_duty','movement_back_to_duty','movement_flagged');
UPDATE notification_registry SET audience = '[{"t":"detachment_supervisor"}]'::jsonb
  WHERE source='personal' AND key='arrival_soundoff_overdue';
UPDATE notification_registry SET audience = '[{"t":"subject_guard"}]'::jsonb
  WHERE source='personal' AND key IN ('arrival_soundoff_reminder','document.expiring','document.expired');
-- crosscheck.audit_pending: seeded audience carried 6 aspirational class
-- targets legacy never notified — parity narrowing; re-add in Settings if wanted.
UPDATE notification_registry SET audience = '[{"t":"detachment_supervisor"}]'::jsonb
  WHERE source='supervisor' AND key IN ('crosscheck.audit_pending','dar.dc_reminder');
-- Discipline: pin the audiences to the exact target arrays the legacy
-- resolvers compute (NUDGE_TARGETS / ESCALATION_TARGETS in
-- lib/discipline/nudge-core.ts) so the flip below is self-defending even if
-- the seed had drifted. No-op against the verified live rows.
UPDATE notification_registry SET audience = '[{"t":"class_admin","c":"discipline"},{"t":"class_manager","c":"discipline"}]'::jsonb
  WHERE source='personal' AND key='discipline.stalled_case_nudge';
UPDATE notification_registry SET audience = '[{"t":"class_manager","c":"discipline"},{"t":"department_manager_global"}]'::jsonb
  WHERE source='personal' AND key='discipline.stalled_case_escalation';

-- ── 2. Honesty markers for kinds that CANNOT route via registry ──────────
-- request_materialized / request_auto_returned rows are inserted by raw SQL
-- inside materialize_one_request() / cron_materialize_due_requests() — the
-- dispatcher never sees them, so retain + description note (Settings stops
-- implying re-targetability).
UPDATE notification_registry SET
  audience = '[{"t":"retain"}]'::jsonb,
  description = description || ' Recipients are fixed inside the materialization job; not re-targetable from Settings.'
  WHERE source='personal' AND key IN ('request_materialized','request_auto_returned')
    AND description NOT LIKE '%materialization job%';

-- ── 3. The flips (27) — zero recipient change by construction ────────────
UPDATE notification_registry SET route_via_registry = true
  WHERE source='personal' AND key IN (
    'vote_needed','vote_cast','vote_cast_disagree','request_new_in_queue','request_resubmitted',
    'movement_acknowledged','movement_approved_back_to_duty','movement_back_to_duty','movement_flagged',
    'movement_discipline_case_filed','awol_unverified_flip','accessibility_overdue_nudge',
    'arrival_soundoff_overdue','arrival_soundoff_reminder','arrival_soundoff_officer_escalation',
    'sa_payroll.open_duty_nudge','training.refresher_due_personal','training.retro_warning',
    'discipline.stalled_case_nudge','discipline.stalled_case_escalation',
    'document.expiring','document.expired'
  );
UPDATE notification_registry SET route_via_registry = true
  WHERE source='supervisor' AND key IN (
    'crosscheck.audit_pending','dar.dc_reminder','document.expiry_digest',
    'mcdo_import.contact_changed','training.exam_failed_final'
  );
-- NOT flipped, deliberately:
--   * personal:request_cancelled — legacy audience is conditional on WHO
--     cancelled (subject + admin-pool XOR supervisor); inexpressible as a
--     static audience. The per-kind dispatch rework makes the flag LIVE in
--     code, so the owner can flip it in Settings knowingly (accepting the
--     unconditional audience shown there).
--   * personal:website.lead_assigned — recipient is the per-call assignee the
--     admin picks; no audience grammar for that. Stays retain; the write path
--     now honors the enabled toggle.
